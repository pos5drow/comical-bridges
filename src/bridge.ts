/**
 * Atsumaru bridge — a real-site bridge for https://atsu.moe, built in the gitignored sandbox.
 *
 * Atsumaru is API-based (JSON), so this uses fetchJson, not cheerio. Field mappings and the
 * three-tier image resolution are ported directly from the Keiyoushi reference (see
 * sandbox/.ref/Atsumaru.kt + Dto.kt). Lists + search + the read path; tri-state genre/tag
 * filters remain a further extension.
 *
 * NOT committed to the repo: bridges targeting specific third-party sites stay out of tree.
 * The backend URL is a user setting.
 */
import {
  BridgeBase,
  type BridgeInfo,
  type Chapter,
  type Filter,
  type HttpRequest,
  type HttpResponse,
  type InferSettings,
  type InfoCell,
  type LinkTarget,
  type ListRequest,
  type Page,
  type PagedResults,
  type RelatedKind,
  type RelatedSeriesGroup,
  type SearchRequest,
  type SeriesEntry,
  type SeriesInfo,
  type SeriesList,
  type SeriesStatus,
  type SettingActionResult,
  type SettingDescriptor,
  type SettingsForm,
  type SortOption,
  defineBridge,
  defineSettings,
  Lock,
  nextPageCursor,
  pageFromCursor,
  parseFilterIncludeExclude,
  rateLimitedMessage,
  seriesGoneMessage,
} from "@comical/sdk";
import { hintsForType } from "./cover-hints";
import { bridgeIcon } from "./core/icon";

/**
 * Atsumaru is a single fixed public site, so its base URL is a constant — not a user setting
 * (that pattern is for BYO/self-hosted backends like Komga). The only genuine preference is the
 * adult-content toggle (the reference's +18 mode → `&adult=1`).
 */
const BASE_URL = "https://atsu.moe";
/**
 * Images (covers + chapter pages) live on the CDN, which is what the site itself loads from. The
 * legacy `atsu.moe/static/…` path only 301s here, and its nginx intermittently answers `410 Gone`
 * instead under a reader's burst of page requests — so some pages failed to load for us but never
 * on the site.
 */
const CDN_URL = "https://cdn.atsu.moe";
/** Cloudflare challenges a client it has decided is a bot for a while; asking again only extends it. */
const CHALLENGE_WAIT_MS = 5 * 60 * 1000;

const TEST_LOGIN = "test-login";

const SETTINGS = defineSettings([
  { type: "boolean", key: "adult", label: "Show adult content", default: false },
  // Favorites need an atsu.moe account; browsing works without these.
  { type: "string", key: "username", label: "Username", description: "atsu.moe account (for favorites)", secret: true },
  { type: "string", key: "password", label: "Password", secret: true },
]);
type Settings = InferSettings<typeof SETTINGS>;

// ── Wire DTOs (shapes from sandbox/.ref/Dto.kt) ────────────────────────────────

interface MangaDto {
  id: string;
  title: string;
  poster?: unknown;
  image?: unknown;
  /** The list/browse endpoints return the cover as `image` (full-size original .jpg) PLUS pre-generated
   *  webp variants `smallImage` (180x180 SQUARE crop), `mediumImage` (360x540, 2:3) and `largeImage`
   *  (400x600, 2:3). Cards use `mediumImage` (smallest 2:3 — `smallImage`'s square crop would make 2:3
   *  cards square); the detail hero uses `largeImage`. See `resolveCover`. (Detail nests the same keys
   *  under a `poster` object, which resolveCover also handles.) */
  smallImage?: unknown;
  mediumImage?: unknown;
  largeImage?: unknown;
  /** The Typesense search documents name the SAME variants differently: `poster` is the full-size
   *  original (a .png here, and it can be huge — 1656x2618 / 6.4 MB is a real example), with
   *  `posterMedium` (360x540, 2:3) and `posterSmall` (180x180 SQUARE crop) beside it. There is no
   *  `posterLarge`. Cards use `posterMedium` for the same reason they use `mediumImage`. */
  posterSmall?: unknown;
  posterMedium?: unknown;
  authors?: unknown;
  synopsis?: string;
  genres?: unknown;
  tags?: unknown;
  status?: string;
  type?: string;
  /** Detail-only. `otherNames` routinely repeats `title` in another casing; see `altTitles`. */
  englishTitle?: unknown;
  otherNames?: unknown;
  /** Out of 10. NOT averaged over `reviewCount` — that counts written reviews, and a series with one
   *  review carries a many-decimal average — so the site gives no sample size for it. */
  avgRating?: unknown;
  /** Already abbreviated by the site ("716.5K"). */
  views?: unknown;
  /** Epoch ms at midnight UTC on 1 January: a release YEAR, not a date. */
  released?: unknown;
  /** Scanlation teams aggregated for this series; Atsumaru labels them Alpha/Beta/Gamma/… */
  scanlators?: Array<{ id: string; name: string }>;
  /** Editorial related series, each typed (SpinOff/Sequel/Prequel/…). Only on the detail payload. */
  relations?: Array<{ type?: string; manga?: MangaDto }>;
  /** Algorithmic "you might also like" rails on the detail payload. */
  recommendations?: MangaDto[];
  similarManga?: MangaDto[];
}

interface BrowseMangaDto {
  items: MangaDto[];
}

/** Response from /api/explore/availableFilters — public endpoint for browse filter data. */
interface AvailableFiltersDto {
  genres?: Array<{ id: string | number; name: string }>;
  tags?: Array<{ id: string | number; name: string }>;
}

/** Typesense search response (from /collections/manga/documents/search). */
interface SearchResultsDto {
  page: number;
  found: number;
  hits: Array<{ document: MangaDto }>;
  request_params: { per_page: number };
}

interface MangaObjectDto {
  /** Null for an id the site doesn't know (deleted, or never existed) — still an HTTP 200. */
  mangaPage: MangaDto | null;
}

interface ChapterDto {
  id: string;
  number: number;
  title: string;
  createdAt?: number | string;
  /** Which scanlation team produced this chapter (maps to MangaDto.scanlators[].id). */
  scanlationMangaId?: string;
  pageCount?: number;
}

interface AllChaptersDto {
  chapters: ChapterDto[];
}

interface PageObjectDto {
  readChapter: { pages: Array<{ image: string }> };
}

const PROTOCOL_REGEX = /^https?:?\/\//;
const PER_PAGE = 40;
const TYPES = "Manga,Manwha,Manhua,OEL";
// A realistic desktop browser UA — Atsumaru/Cloudflare reject the default runtime UA.
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// Genre name → Typesense genreId, and sort fields — from sandbox/.ref/Filters.kt.
const GENRES: ReadonlyArray<{ id: string; name: string }> = [
  { id: "39", name: "Action" }, { id: "37", name: "Adventure" }, { id: "6", name: "Comedy" },
  { id: "31", name: "Drama" }, { id: "36", name: "Fantasy" }, { id: "44", name: "Horror" },
  { id: "29", name: "Martial Arts" }, { id: "32", name: "Mystery" }, { id: "18", name: "Psychological" },
  { id: "9", name: "Romance" }, { id: "1", name: "Sci-Fi" }, { id: "7", name: "Slice of Life" },
  { id: "22", name: "Supernatural" }, { id: "19", name: "Thriller" }, { id: "5", name: "Tragedy" },
];
const STATUSES = ["Ongoing", "Completed", "Hiatus", "Canceled"];
// Sort fields verified sortable against the live Typesense schema (the reference's `avgRating`
// and `title` 404 — it's `mbRating`, and `title` isn't a sort field).
const SORTS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "views", label: "Popularity" }, { value: "trending", label: "Trending" },
  { value: "dateAdded", label: "Date Added" }, { value: "released", label: "Release Date" },
  { value: "mbRating", label: "Top Rated" }, { value: "chapterCount", label: "Chapter Count" },
];

// Atsumaru tags each editorial relation with a PascalCase `type` (AniList-style). Map the known
// ones to a display label + semantic `kind`; unknown types fall back to a humanized label + "other".
const RELATION_LABELS: Record<string, { label: string; kind: RelatedKind }> = {
  Sequel: { label: "Sequels", kind: "sequel" },
  Prequel: { label: "Prequels", kind: "prequel" },
  SpinOff: { label: "Spin-offs", kind: "spin-off" },
  SideStory: { label: "Side Stories", kind: "side-story" },
  Alternative: { label: "Alternative Versions", kind: "alternative" },
  AlternativeVersion: { label: "Alternative Versions", kind: "alternative" },
  SharedUniverse: { label: "Same Universe", kind: "same-universe" },
  Character: { label: "Shared Characters", kind: "same-universe" },
  Adaptation: { label: "Adaptations", kind: "adaptation" },
  MainStory: { label: "Main Story", kind: "other" },
  Parent: { label: "Parent Story", kind: "other" },
  Summary: { label: "Summaries", kind: "other" },
  Other: { label: "Related", kind: "other" },
};

const STATUS_MAP: Record<string, SeriesStatus> = {
  ongoing: "ongoing",
  completed: "completed",
  hiatus: "hiatus",
  canceled: "cancelled",
  cancelled: "cancelled",
};

function parseJson<T>(url: string, body: string): T {
  try {
    return JSON.parse(body) as T;
  } catch {
    throw new Error(`atsu.moe answered non-JSON for ${url}: ${body.slice(0, 80)}`);
  }
}

class AtsumaruBridge extends BridgeBase<Settings> {
  /**
   * The platform User-Agent when the host gives a browser one (what its web check's web view sends),
   * else a fixed desktop Chrome one. A challenge answered in a web view with a borrowed User-Agent
   * never clears, so a bridge behind Cloudflare sends the platform's.
   */
  private get ua(): string {
    const host = this.userAgent;
    return host && host.startsWith("Mozilla/5.0") ? host : USER_AGENT;
  }

  readonly info: BridgeInfo = {
    id: "pos5drow.atsumaru",
    name: "Atsumaru",
    version: "0.4.10",
    contractVersion: "2.1.0",
    languages: ["en"],
    nsfw: false,
    capabilities: ["lists", "search", "filters", "sort", "settings", "favorites", "exclude-tags"],
    ratings: true,
    iconUrl: bridgeIcon("atsumaru"),
    // atsu.moe tolerates ~2 req/s; serialize and space requests to stay polite. Every host
    // (server, web, native) inherits this — no per-host configuration needed.
    rateLimit: { maxConcurrent: 1, minIntervalMs: 550 },
    // Paces a chapter download's page fetches against the image host.
    assetRateLimit: { maxConcurrent: 2, minIntervalMs: 500 },
    linkHosts: ["atsu.moe"],
  };

  private tagCache = new Map<string, string>(); // tagId → tagName
  private tagPrewarmed = false;
  // Serializes login() so concurrent 401s share one in-flight login instead of racing to log in twice.
  private readonly loginLock = new Lock();

  private async prewarmTagCache(): Promise<void> {
    if (this.tagPrewarmed) return;
    this.tagPrewarmed = true;
    try {
      const data = await this.getJson<AvailableFiltersDto>(`${this.base()}/api/explore/availableFilters`);
      for (const tag of data.tags ?? []) {
        const id = String(tag.id);
        if (id && tag.name) this.tagCache.set(id, tag.name);
      }
    } catch { /* prewarm failure is non-fatal */ }
  }

  async getTags(query = ""): Promise<import("@comical/contract").Tag[]> {
    if (this.tagCache.size === 0) await this.prewarmTagCache();
    const q = query.toLowerCase();
    const results: import("@comical/contract").Tag[] = [];
    for (const [id, label] of this.tagCache)
      if (!q || label.toLowerCase().includes(q)) results.push({ id, label });
    return results.sort((a, b) => a.label.localeCompare(b.label)).slice(0, 50);
  }

  getSettings(): SettingDescriptor[] {
    return [...SETTINGS];
  }

  async loadSettings(): Promise<SettingsForm> {
    const field = (key: keyof Settings) => SETTINGS.find((d) => d.key === key)!;
    return {
      sections: [
        { title: "Content", items: [field("adult")] },
        {
          title: "Account",
          footer: "Only favorites need an account; browsing works without one.",
          items: [field("username"), field("password"), { type: "action", key: TEST_LOGIN, label: "Test login" }],
        },
      ],
    };
  }

  async runSettingAction(key: string): Promise<SettingActionResult> {
    if (key !== TEST_LOGIN) throw new Error(`unknown settings action "${key}"`);
    const username = this.setting("username");
    if (!username || !this.setting("password")) return { ok: false, message: "Enter a username and password first." };
    const rejected = await this.loginLock.run(() => this.attemptLogin());
    return rejected ? { ok: false, message: rejected } : { ok: true, message: `Signed in as ${username}` };
  }

  private base(): string {
    return BASE_URL;
  }

  /** Browser-like headers; mirrors the reference's apiHeaders (Accept, Referer) + a real UA. */
  private apiHeaders(): Record<string, string> {
    return {
      "User-Agent": this.ua,
      Accept: "*/*",
      Referer: `${this.base()}/`,
    };
  }

  /**
   * A Cloudflare challenge is a refusal to wait out, not a body to parse. atsu.moe sits behind
   * Cloudflare, which challenges datacenter IPs (and, sometimes, a burst from a phone) with a 403
   * HTML page — parsed as JSON, that surfaced as an opaque "JSON Parse error" instead of a hold.
   */
  protected override async request(req: HttpRequest): Promise<HttpResponse> {
    const res = await super.request(req);
    const mitigated = Object.entries(res.headers).find(([k]) => k.toLowerCase() === "cf-mitigated")?.[1];
    if (mitigated?.toLowerCase().includes("challenge")) {
      throw new Error(rateLimitedMessage(CHALLENGE_WAIT_MS, "challenged by Cloudflare"));
    }
    return res;
  }

  /**
   * GET an API body, but fail loudly on a non-2xx answer. The runtime hands a 404's plain-text body
   * straight back, so without this a retired endpoint surfaced as an opaque "JSON Parse error"
   * instead of naming the URL that broke.
   */
  private async getText(url: string): Promise<string> {
    const res = await this.request({ url, headers: this.apiHeaders() });
    if (res.status >= 400) throw new Error(`atsu.moe answered HTTP ${res.status} for ${url}: ${res.body.slice(0, 80)}`);
    return res.body;
  }

  /** GET + parse JSON, naming the URL (and what came back) when the answer isn't JSON. */
  private async getJson<T>(url: string): Promise<T> {
    return parseJson<T>(url, await this.getText(url));
  }

  /** Three-tier image resolution, ported from Dto.kt getImagePath + toSManga. */
  private resolveImage(raw: unknown): string | undefined {
    let path: string | undefined;
    if (typeof raw === "string") path = raw;
    else if (raw && typeof raw === "object" && typeof (raw as { image?: unknown }).image === "string") {
      path = (raw as { image: string }).image;
    }
    if (!path) return undefined;

    const cleaned = path.replace(/^\//, "").replace(/^static\//, "");
    let url: string;
    if (/^https?/.test(cleaned)) url = cleaned;
    else if (cleaned.startsWith("//")) url = `https:${cleaned}`;
    else url = `${CDN_URL}/static/${cleaned}`;
    // Absolute URLs on the legacy origin path get the same CDN rewrite as relative ones.
    return url
      .replace(PROTOCOL_REGEX, "https://")
      .replace(/^https:\/\/(?:www\.)?atsu\.moe\/static\//, `${CDN_URL}/static/`);
  }

  /**
   * Best cover URL for a display size. Atsumaru ships pre-generated smaller poster variants — its own
   * site loads `small`/`medium` for grid cards and only the full poster for the detail hero — so cards
   * must NOT pull the full-res poster (a needless multi-hundred-KB download + decode per card, a real
   * scroll cost). Cards pass `"small"` (smallest available), the detail hero passes `"large"` (full).
   *
   * Handles all three response shapes Atsumaru serves (see the DTO comments): the flat
   * `image`/`smallImage`/`mediumImage`/`largeImage` family (browse lists, related series, bookmarks),
   * the same keys nested under a `poster` OBJECT (detail), and the Typesense search family, which
   * renames them `poster` (full-size original) / `posterMedium` / `posterSmall`. Falls back through
   * larger sizes, then the base poster, then `image`.
   */
  private resolveCover(
    dto: {
      image?: unknown;
      smallImage?: unknown;
      mediumImage?: unknown;
      largeImage?: unknown;
      posterSmall?: unknown;
      posterMedium?: unknown;
      poster?: unknown;
    },
    size: "small" | "large",
  ): string | undefined {
    // Atsumaru exposes the cover as a full-size original (`image` on the list/detail shapes, `poster`
    // on the search shape — a multi-MB download either way) plus pre-generated webp variants: a
    // 180x180 SQUARE center-crop (`smallImage`/`posterSmall` — for compact list UIs, NOT a 2:3 cover),
    // a 360x540 2:3 (`mediumImage`/`posterMedium`, ~70-80 KB) and, on the non-search shapes only, a
    // 400x600 2:3 `largeImage`. Cards want the smallest 2:3 image, so they take the medium variant and
    // deliberately SKIP the small one (its square crop would render our 2:3 cards as squares). The
    // detail hero takes `largeImage`. Serving the full original per card is a needless multi-hundred-KB
    // (search: multi-MB) download + decode, so every size falls back to the original only as a last
    // resort. Both naming families are checked, since a shape carries one or the other, never both.
    const pick = (o: Record<string, unknown> | undefined): string | undefined =>
      o &&
      (size === "small"
        ? // medium = smallest 2:3; skip the square smallImage/posterSmall
          [o.mediumImage, o.posterMedium, o.largeImage, o.image]
        : [o.largeImage, o.mediumImage, o.posterMedium, o.image]
      ).find((v): v is string => typeof v === "string" && v.length > 0);

    const flat = pick(dto as Record<string, unknown>);
    if (flat) return this.resolveImage(flat);

    const poster = dto.poster;
    if (poster && typeof poster === "object" && !Array.isArray(poster)) {
      const fromObject = pick(poster as Record<string, unknown>);
      if (fromObject) return this.resolveImage(fromObject);
    }
    // Last resort: a bare `poster` string, else the full `image`.
    return this.resolveImage(typeof poster === "string" ? poster : dto.image);
  }

  /** Flatten authors/genres which may be string[] or {name}[]. */
  private static names(element: unknown): string[] {
    if (!Array.isArray(element)) return [];
    return element
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object" && typeof (item as { name?: unknown }).name === "string") {
          return (item as { name: string }).name;
        }
        return undefined;
      })
      .filter((s): s is string => !!s);
  }

  /** `englishTitle` + `otherNames`, minus blanks, repeats, and anything that is just `title` again. */
  private static altTitles(dto: MangaDto): string[] {
    const seen = new Set([dto.title.trim().toLowerCase()]);
    const out: string[] = [];
    for (const raw of [dto.englishTitle, ...(Array.isArray(dto.otherNames) ? dto.otherNames : [])]) {
      const name = typeof raw === "string" ? raw.trim() : "";
      if (!name || seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      out.push(name);
    }
    return out;
  }

  /** The facts the app only prints. Values are cut to the contract's 80-char cell limit. */
  private static infoCells(dto: MangaDto): InfoCell[] {
    const cells: InfoCell[] = [];
    if (typeof dto.released === "number" && Number.isFinite(dto.released)) {
      // UTC, or the site's midnight-on-New-Year's timestamp reads as the previous year west of Greenwich.
      const year = new Date(dto.released).getUTCFullYear();
      if (year >= 1900 && year <= 2100) cells.push({ label: "Year", value: String(year) });
    }
    const views =
      typeof dto.views === "string" ? dto.views.trim()
      : typeof dto.views === "number" && dto.views > 0 ? String(dto.views)
      : "";
    if (views) cells.push({ label: "Views", value: views.slice(0, 80) });
    return cells;
  }

  /** Split authors into author/artist names by `type`, deduped (ports Dto.kt toSManga). */
  private static credits(element: unknown): { authors: string[]; artists: string[] } {
    const authors = new Set<string>();
    const artists = new Set<string>();
    if (Array.isArray(element)) {
      for (const item of element) {
        if (typeof item === "string") {
          authors.add(item);
        } else if (item && typeof item === "object") {
          const name = (item as { name?: unknown }).name;
          const type = (item as { type?: unknown }).type;
          if (typeof name !== "string") continue;
          if (type === "Artist") artists.add(name);
          else authors.add(name); // "Author" or untyped
        }
      }
    }
    return { authors: [...authors], artists: [...artists] };
  }

  private toEntry(dto: MangaDto): SeriesEntry {
    const entry: SeriesEntry = { id: dto.id, title: dto.title, ...hintsForType(dto.type) };
    // Cards use the SMALL pre-generated variant (what the site's own grid loads) — not the full poster.
    const thumb = this.resolveCover(dto, "small");
    if (thumb) entry.thumbnailUrl = thumb;
    return entry;
  }

  /** "SpinOff" → "Spin Off"; fallback label for relation types not in RELATION_LABELS. */
  private static humanizeRelation(type: string): string {
    return type.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/_/g, " ").trim() || "Related";
  }

  /**
   * Build the detail page's related-series rails from the three sources atsu.moe exposes on
   * `mangaPage`: typed editorial `relations` (grouped by type), then algorithmic `similarManga`
   * and `recommendations`. Empty sources are omitted; entries missing an id/title are dropped.
   */
  private relatedGroups(dto: MangaDto): RelatedSeriesGroup[] {
    const groups: RelatedSeriesGroup[] = [];

    // Editorial relations come typed — group by type, preserving first-seen order.
    const byType = new Map<string, SeriesEntry[]>();
    for (const rel of dto.relations ?? []) {
      const manga = rel?.manga;
      if (!manga?.id || !manga.title) continue;
      const key = typeof rel.type === "string" && rel.type ? rel.type : "Other";
      const list = byType.get(key) ?? [];
      list.push(this.toEntry(manga));
      byType.set(key, list);
    }
    for (const [type, series] of byType) {
      if (series.length === 0) continue;
      const mapped = RELATION_LABELS[type];
      groups.push({
        label: mapped?.label ?? AtsumaruBridge.humanizeRelation(type),
        kind: mapped?.kind ?? "other",
        series,
      });
    }

    const mapEntries = (list: MangaDto[] | undefined): SeriesEntry[] =>
      (list ?? []).filter((m) => m?.id && m.title).map((m) => this.toEntry(m));

    const similar = mapEntries(dto.similarManga);
    if (similar.length > 0) groups.push({ label: "Similar", kind: "similar", series: similar });
    const recommended = mapEntries(dto.recommendations);
    if (recommended.length > 0) groups.push({ label: "Recommended", kind: "recommended", series: recommended });

    return groups;
  }

  // ── Required + capability methods ────────────────────────────────────────────

  /**
   * Atsumaru's browsable lists. The site retired its `/api/infinite/{list}` routes (2026-10): its
   * browse page now serves every list either as a Typesense query with a `sort_by` (trending, plus
   * the sorts in SORTS) or from a dedicated `/api/home2/{endpoint}` route for the curated/temporal
   * ones (recently updated, popular, hot updates, …). Each entry records which path it takes.
   */
  private static readonly LISTS: ReadonlyArray<
    SeriesList & ({ source: "typesense"; sort: string } | { source: "home2"; endpoint: string })
  > = [
    { id: "trending", name: "Trending", layout: "carousel", featured: true, source: "typesense", sort: "trending" },
    { id: "recentlyUpdated", name: "Recently Updated", layout: "grid", featured: true, source: "home2", endpoint: "recentlyUpdated" },
  ];

  async getLists(): Promise<SeriesList[]> {
    return AtsumaruBridge.LISTS.map((list) => {
      const { id, name, layout, featured } = list;
      return { id, name, layout, featured };
    });
  }

  async getListItems(listId: string, req: ListRequest = {}): Promise<PagedResults<SeriesEntry>> {
    const list = AtsumaruBridge.LISTS.find((l) => l.id === listId);
    if (!list) throw new Error(`unknown list: ${listId}`);

    if (list.source === "typesense") {
      // Same query the site's browse page issues for this sort: a wildcard search, sorted.
      return this.getSearchResults({
        text: "",
        cursor: req.cursor,
        sort: { key: list.sort, ascending: false },
        ...(req.excludedTags ? { excludedTags: req.excludedTags } : {}),
      });
    }

    // home2 routes are offset-paged and mirror the browse page's query params: `types` and
    // `mediums` narrow to comics (the site also hosts novels now), `adult=1` mirrors +18 mode, and
    // `excludedTags` is the same comma-joined negation the search path pushes down.
    const page = pageFromCursor(req.cursor);
    const params = new URLSearchParams({
      offset: String((page - 1) * PER_PAGE),
      limit: String(PER_PAGE),
      types: TYPES,
      mediums: "Comic",
    });
    if (this.setting("adult") === true) params.set("adult", "1");
    const excluded = (req.excludedTags ?? []).map((t) => String(t).trim()).filter(Boolean);
    if (excluded.length) params.set("excludedTags", excluded.join(","));
    const url = `${this.base()}/api/home2/${list.endpoint}?${params.toString()}`;
    const data = await this.getJson<BrowseMangaDto>(url);
    const items = (data.items ?? []).map((d) => this.toEntry(d));
    // A short page is the last one — the endpoint reports no total.
    return { items, nextCursor: nextPageCursor(page, items.length >= PER_PAGE) };
  }

  /**
   * Text search via Atsumaru's Typesense endpoint (proxied keyless on atsu.moe). Ported from the
   * reference's searchMangaRequest/searchMangaParse. Page is 1-based here (unlike the 0-indexed
   * infinite-scroll list endpoints). Tri-state genre/tag filters are a further extension.
   */
  getFilters(): Promise<Filter[]> {
    // Kick off tag cache pre-warm in the background so it's ready when the user types.
    void this.prewarmTagCache();
    return Promise.resolve([
      { type: "multiselect", key: "genre", label: "Genres", excludable: true, options: GENRES.map((g) => ({ value: g.id, label: g.name })) },
      { type: "multiselect", key: "status", label: "Status", options: STATUSES.map((s) => ({ value: s, label: s })) },
      { type: "tag-multiselect", key: "tag", label: "Tag", excludable: true },
      { type: "number", key: "year", label: "Release year", min: 1900, max: 2100 },
      { type: "number", key: "minChapters", label: "Minimum chapters", min: 0 },
    ]);
  }

  getSortOptions(): Promise<SortOption[]> {
    return Promise.resolve(SORTS.map((s) => ({ key: s.value, label: s.label })));
  }

  async getSearchResults(req: SearchRequest): Promise<PagedResults<SeriesEntry>> {
    // Typesense pages are 1-based (unlike the 0-indexed infinite-scroll endpoints above).
    const page = pageFromCursor(req.cursor);
    // Single-quoted so the backtick field-quoting from Typesense's syntax stays literal.
    const clauses = [
      "hidden:!=true",
      ...(this.setting("adult") === true ? [] : ["isAdult:=false"]),
      // Drop pornographic ratings but keep unrated docs. A negation matches docs missing the field;
      // Typesense no longer accepts the old `mbContentRating:!=*` "unset" test (400: "Filter value
      // cannot be empty"), and this is the clause the site itself now sends.
      "mbContentRating:!=[`Pornographic`]",
      // atsu.moe also indexes light novels now (`medium: "Novel"`); this is a comic reader, so drop
      // them the way the site's own "Comic" medium filter does (a negation, so docs that predate the
      // field still match).
      "medium:!=[`Novel`]",
      "views:>0",
    ];

    for (const f of req.filters ?? []) {
      const arr = Array.isArray(f.value) ? f.value : [];
      if (f.key === "genre") {
        const { include, exclude } = parseFilterIncludeExclude(f.value);
        if (include.length) clauses.push(include.map((id) => `genreIds:=\`${id}\``).join(" && "));
        for (const id of exclude) clauses.push(`genreIds:!=\`${id}\``);
      } else if (f.key === "status" && arr.length) clauses.push(`status:=[${arr.map((s) => `\`${s}\``).join(",")}]`);
      else if (f.key === "tag") {
        const { include, exclude } = parseFilterIncludeExclude(f.value);
        for (const id of include) if (String(id).trim()) clauses.push(`tagIds:=\`${String(id).trim()}\``);
        for (const id of exclude) if (String(id).trim()) clauses.push(`tagIds:!=\`${String(id).trim()}\``);
      }
      else if (f.key === "year" && typeof f.value === "number") clauses.push(`releaseYear:=[${f.value}]`);
      else if (f.key === "minChapters" && typeof f.value === "number") clauses.push(`chapterCount:>=${f.value}`);
    }

    // Persistent per-bridge exclusions (capability "exclude-tags"): negate each tag id so the
    // excluded tags never appear in any search result. Typesense `!=` mirrors the `:=` inclusion above.
    for (const id of req.excludedTags ?? []) {
      if (String(id).trim()) clauses.push(`tagIds:!=\`${String(id).trim()}\``);
    }

    // Sort is its own concern → Typesense sort_by (mirrors the backend's filter_by/sort_by split).
    const sortBy = req.sort ? `${req.sort.key}:${req.sort.ascending ? "asc" : "desc"}` : undefined;

    const params = new URLSearchParams({
      q: req.text.trim() || "*",
      filter_by: clauses.join(" && "),
      page: String(page),
      per_page: String(PER_PAGE),
    });
    if (sortBy) params.set("sort_by", sortBy);
    if (req.text.trim()) {
      params.set("query_by", "title,englishTitle,otherNames,authors");
      params.set("query_by_weights", "4,3,2,1");
      params.set("num_typos", "4,3,2,1");
    }

    const url = `${this.base()}/collections/manga/documents/search?${params.toString()}`;
    const body = await this.getText(url);

    // Typesense returns { hits: [{ document }], found, page, request_params } — fall back to the
    // browse shape if the proxy ever answers with { items } instead (matches the reference).
    if (body.includes('"hits"')) {
      const data = parseJson<SearchResultsDto>(url, body);
      const items = (data.hits ?? []).map((h) => this.toEntry(h.document));
      const perPage = data.request_params?.per_page || PER_PAGE;
      // Typesense reports the total, so "is there more" is exact here rather than inferred.
      return { items, nextCursor: nextPageCursor(page, data.page * perPage < data.found) };
    }
    const data = parseJson<BrowseMangaDto>(url, body);
    const items = (data.items ?? []).map((d) => this.toEntry(d));
    return { items, nextCursor: nextPageCursor(page, items.length >= PER_PAGE) };
  }

  async getSeriesDetails(seriesId: string): Promise<SeriesInfo> {
    const dto = await this.mangaPage(seriesId);

    const info: SeriesInfo = { id: seriesId, title: dto.title };
    // The detail hero keeps the full/large poster (that's what the site's detail page loads too).
    const thumb = this.resolveCover(dto, "large");
    if (thumb) info.thumbnailUrl = thumb;
    if (dto.synopsis?.trim()) info.description = dto.synopsis.trim();

    const { authors, artists } = AtsumaruBridge.credits(dto.authors);
    if (authors.length > 0) info.author = authors.join(", ");
    if (artists.length > 0) info.artist = artists.join(", ");

    // `type` (Manga / Manhwa / Manhua / …) is the series' format, surfaced as its own Type cell rather
    // than mixed into the genre chips.
    if (dto.type) info.type = dto.type;
    Object.assign(info, hintsForType(dto.type));

    const groups: import("@comical/contract").TagGroup[] = [];

    // Genres are a leading `kind: "genre"` tag group (no separate `genres` axis). Reverse-map each
    // genre name to its Typesense genreId (the same ids the "genre" search filter uses), so a tapped
    // genre chip drives that filter. Names outside the table stay display-only (no id at that index).
    const genres = AtsumaruBridge.names(dto.genres);
    if (genres.length > 0) {
      const genreIdByName = new Map(GENRES.map((g) => [g.name.toLowerCase(), g.id] as const));
      const genreIds = genres.map((n) => genreIdByName.get(n.toLowerCase()) ?? "");
      const genreGroup: import("@comical/contract").TagGroup = { label: "Genres", kind: "genre", tags: genres };
      if (genreIds.some(Boolean)) genreGroup.tagIds = genreIds;
      groups.push(genreGroup);
    }

    // Atsumaru exposes `tags` separately from genres; each item is {id, name, weight} so carry the ID.
    const rawTags = Array.isArray(dto.tags) ? dto.tags : [];
    if (rawTags.length > 0) {
      const tags: string[] = [];
      const tagIds: string[] = [];
      for (const item of rawTags) {
        const name = typeof item === "string" ? item
          : typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name : null;
        const rawId = item && typeof item === "object" ? (item as { id?: unknown }).id : undefined;
        const id = rawId !== undefined && rawId !== null ? String(rawId) : "";
        if (name) {
          tags.push(name); tagIds.push(id);
          if (id) this.tagCache.set(id, name);
        }
      }
      if (tags.length > 0) {
        const group: import("@comical/contract").TagGroup = { label: "Tags", kind: "theme", tags };
        if (tagIds.every(Boolean)) group.tagIds = tagIds;
        groups.push(group);
      }
    }

    if (groups.length > 0) info.tagGroups = groups;

    info.status = STATUS_MAP[dto.status?.toLowerCase().trim() ?? ""] ?? "unknown";

    const altTitles = AtsumaruBridge.altTitles(dto);
    if (altTitles.length > 0) info.altTitles = altTitles;

    // No `votes`: see `MangaDto.avgRating`. An unrated series comes back null or 0, never a real zero.
    if (typeof dto.avgRating === "number" && dto.avgRating > 0) {
      info.rating = { score: Math.min(1, dto.avgRating / 10) };
    }

    const infoCells = AtsumaruBridge.infoCells(dto);
    if (infoCells.length > 0) info.infoCells = infoCells;

    const related = this.relatedGroups(dto);
    if (related.length > 0) info.relatedSeriesGroups = related;

    return info;
  }

  override async getChapters(seriesId: string): Promise<Chapter[]> {
    const url = `${this.base()}/api/manga/allChapters?mangaId=${encodeURIComponent(seriesId)}`;
    const raw = (await this.getJson<AllChaptersDto>(url)).chapters ?? [];
    // An unknown id gets an empty list here too, so an empty answer asks the series page whether the
    // series still exists — that's the only endpoint that says so.
    if (raw.length === 0) await this.mangaPage(seriesId);

    // Atsumaru aggregates multiple scanlation teams; `allChapters` returns every team's chapters, so
    // a chapter number can appear once per team. Keep them all and label each with its team name
    // (Alpha/Gamma/…). Only multi-team series pay the extra lookup for the id→name map.
    const teamIds = new Set(raw.map((c) => c.scanlationMangaId).filter((s): s is string => !!s));
    const multiTeam = teamIds.size > 1;
    const teamName = multiTeam ? await this.scanlatorNames(seriesId) : new Map<string, string>();

    return raw
      .map((c) => {
        const base = c.title?.trim() || `Chapter ${c.number}`;
        const team = c.scanlationMangaId ? teamName.get(c.scanlationMangaId) : undefined;
        const chapter: Chapter = {
          id: c.id,
          name: multiTeam && team ? `${base} — ${team}` : base,
        };
        if (Number.isFinite(c.number)) chapter.number = c.number;
        if (team) chapter.group = team;
        if (Number.isFinite(c.pageCount)) chapter.pageCount = c.pageCount;
        const published = parseDate(c.createdAt);
        if (published !== undefined) chapter.publishedAt = published;
        return chapter;
      })
      .filter((c) => c.id.length > 0)
      .sort((a, b) => (a.number ?? 0) - (b.number ?? 0)); // ascending; conformance wants consistency
  }

  /** The series page, or a series-gone error when the site no longer knows the id. */
  private async mangaPage(seriesId: string): Promise<MangaDto> {
    const url = `${this.base()}/api/manga/page?id=${encodeURIComponent(seriesId)}`;
    const page = (await this.getJson<MangaObjectDto>(url)).mangaPage;
    if (!page) throw new Error(seriesGoneMessage());
    return page;
  }

  /** Map scanlationMangaId → team name (Alpha/Beta/…) from the manga page's `scanlators` list. */
  private async scanlatorNames(seriesId: string): Promise<Map<string, string>> {
    const page = await this.mangaPage(seriesId);
    const map = new Map<string, string>();
    for (const s of page.scanlators ?? []) if (s?.id && s?.name) map.set(s.id, s.name);
    return map;
  }

  /** Parse a series (`/manga/{id}[/…]`) or reader (`/read/{mangaId}/{chapterId}`) link — no fetch needed. */
  async resolveUrl(url: string): Promise<LinkTarget | null> {
    const path = /^https?:\/\/(?:www\.)?atsu\.moe(\/[^?#]*)/i.exec(url)?.[1] ?? "";
    const read = /^\/read\/([^/]+)\/([^/]+)\/?$/.exec(path);
    if (read) return { seriesId: read[1]!, chapterId: read[2]! };
    const manga = /^\/manga\/([^/]+)(?:\/|$)/.exec(path);
    return manga ? { seriesId: manga[1]! } : null;
  }

  override async getChapterPages(seriesId: string, chapterId: string): Promise<Page[]> {
    const url =
      `${this.base()}/api/read/chapter?mangaId=${encodeURIComponent(seriesId)}` +
      `&chapterId=${encodeURIComponent(chapterId)}`;
    const data = await this.getJson<PageObjectDto>(url);
    const referer = `${this.base()}/`;

    return (data.readChapter?.pages ?? [])
      .map((p, index): Page | undefined => {
        const imageUrl = this.resolveImage(p.image);
        return imageUrl ? { index, imageUrl, headers: { Referer: referer } } : undefined;
      })
      .filter((p): p is Page => p !== undefined);
  }

  // ── Favorites (capability "favorites") — atsu.moe "bookmarks", account-bound ──────────────────
  // Auth is cookie-based: POST /api/auth/login establishes a session; core's gated network holds the
  // cookie. Calls retry once after a fresh login on 401 (lazy login). Credentials are secret settings.

  async getFavorites(): Promise<PagedResults<SeriesEntry>> {
    // Omit the params when false — atsu.moe 400s on empty values (it doesn't accept `adult=`).
    const qs = this.setting("adult") === true ? "?adult=1&includeAdult=1" : "";
    const url = `${this.base()}/api/user/bookmarksPage${qs}`;
    const res = await this.authed({ url, headers: this.apiHeaders() });
    const data = JSON.parse(res.body) as { bookmarks?: BookmarkDto[] };
    const items = (data.bookmarks ?? []).map((b) => this.bookmarkToEntry(b));
    // bookmarksPage returns the whole set in one shot — a single page, so no cursor.
    return { items };
  }

  async addFavorite(seriesId: string): Promise<void> {
    await this.syncBookmark(seriesId, "PlanToRead");
  }

  async removeFavorite(seriesId: string): Promise<void> {
    await this.syncBookmark(seriesId, null);
  }

  /** POST a single bookmark delta; `status: null` removes it. `ts` (set time, ms) is required. */
  private async syncBookmark(mangaId: string, status: string | null): Promise<void> {
    const res = await this.authed({
      url: `${this.base()}/api/user/syncBookmarks`,
      method: "POST",
      headers: { ...this.apiHeaders(), "Content-Type": "application/json" },
      body: JSON.stringify([{ mangaId, status, ts: Date.now() }]),
    });
    if (res.status >= 400) throw new Error(`syncBookmarks failed: ${res.status} ${res.statusText}`);
  }

  /** Run a request; on 401, log in once (session lands in the core cookie jar) and retry. */
  private async authed(req: HttpRequest): Promise<HttpResponse> {
    let res = await this.request(req);
    if (res.status === 401) {
      await this.loginLock.run(() => this.login());
      res = await this.request(req);
    }
    if (res.status >= 400) throw new Error(`${req.url} → ${res.status} ${res.statusText}`);
    return res;
  }

  private async login(): Promise<void> {
    if (!this.setting("username") || !this.setting("password")) {
      throw new Error("favorites require a username + password (set them in this bridge's settings)");
    }
    const rejected = await this.attemptLogin();
    if (rejected) throw new Error(`atsu.moe login failed: ${rejected}`);
  }

  /** Log in with the saved credentials; answers why the site refused them, or null on success. A
   *  transport failure still throws — that isn't the credentials' fault. */
  private async attemptLogin(): Promise<string | null> {
    const username = this.setting("username") ?? "";
    const password = this.setting("password") ?? "";
    const res = await this.request({
      url: `${this.base()}/api/auth/login`,
      method: "POST",
      headers: { ...this.apiHeaders(), "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ username, password }).toString(),
    });
    let parsed: { status?: string; error?: string } = {};
    try { parsed = JSON.parse(res.body) as typeof parsed; } catch { /* non-JSON error body */ }
    if (res.status >= 400 || parsed.status !== "success") return parsed.error ?? (res.statusText || `HTTP ${res.status}`);
    return null;
  }

  private bookmarkToEntry(b: BookmarkDto): SeriesEntry {
    const id = b.id ?? b.mangaId ?? "";
    const entry: SeriesEntry = { id, title: b.title ?? b.englishTitle ?? id };
    // Bookmarks render as cards too — take the small variant when the payload carries one.
    const thumb = this.resolveCover(b, "small");
    if (thumb) entry.thumbnailUrl = thumb;
    return entry;
  }
}

/** A bookmark entry from /api/user/bookmarksPage (fields are defensive — verify against a real account). */
interface BookmarkDto {
  id?: string;
  mangaId?: string;
  title?: string;
  englishTitle?: string;
  poster?: unknown;
  image?: unknown;
  smallImage?: unknown;
  mediumImage?: unknown;
  largeImage?: unknown;
  bookmarkStatus?: string;
}

/** Parse a chapter date that may be epoch ms (number) or an ISO-8601 string. */
function parseDate(value: number | string | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

export default defineBridge((host) => new AtsumaruBridge(host));
