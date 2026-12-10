/**
 * Ported from apps/web/src/components/album/photo-search.tsx (with the
 * mobile screen's hardening, apps/mobile/app/album/search.tsx) - keep them in step.
 *
 * Album > Photos search (B1). The field sits above the timeline; typing shows
 * what we understood at once (people named on this device, a date, a
 * country) and a pause of 600 ms (3+ characters, or a date, country or
 * person on their own) or Enter runs the search. Each run gets its own
 * AbortController and a sequence number, so only the newest answer lands.
 *
 * People never leave the device: the request carries q, the range and
 * country codes only (searchAlbum). A person in the query is applied here,
 * from the persona's own file set: with other words the server is asked for
 * ids only and the hits are kept when the person is in them; a person alone
 * shows that persona's photos and asks the server nothing. Until this
 * device's Personas engine has answered, every run waits (a person's name
 * parsed too early would travel as q).
 *
 * The query that ran is kept as `?q=` on the Photos route, so it is still
 * there after a place page (or anything else) was opened on top and closed.
 * While no search ran, `children` (the chips and the normal feed) show;
 * clearing the field brings them back as they were.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CalendarDays, Globe, MapPin, Search, SearchX, Sparkles, User, X } from "lucide-react";
import type { PersonasEngine } from "@dosya-dev/personas-engine";
import { FilePreviewImage } from "@/components/files/FilePreviewImage";
import { BodyError, LoadMore } from "@/components/album/layouts/parts";
import { EmptyState } from "@/components/EmptyState";
import { SearchGrid, type SearchGroup } from "@/components/album/SearchGrid";
import { CONTENT_NOT_ASKED, mergeSearchItems, searchAlbum, type AlbumSearchResult, type SearchContent, type SearchItem } from "@/lib/album-api";
import { parseAlbumQuery, type ParsedAlbumQuery, type PersonLookup } from "@/lib/album-search-query";
import type { PhotoRow } from "@/lib/personas-device/engine-host";
import { copyKind, plural } from "@/lib/library-request";
import { intlLocale } from "@/lib/locale-state";
import { useLocale, useT } from "@/lib/i18n";
import { toast } from "sonner";

export const SEARCH_DEBOUNCE_MS = 600;
const MIN_CHARS = 3;
/** The engine's largest page of a persona's photos. */
const PERSONA_PAGE = 500;
const PEOPLE_SUGGESTIONS = 5;
/** Where the owner switches AI search on (Settings > AI search). */
export const AI_SEARCH_SETTINGS = "/settings?tab=ai-search";

// Loaded on demand: the engine stays out of the Photos bundle.
const loadEngineHost = () => import("@/lib/personas-device/engine-host");

/**
 * The workspace's Personas engine on this device: `pending` until its status
 * answers, then `ready` with the engine, or `none` (off, locked, signed out,
 * offline).
 */
type People = { state: "pending"; engine: null } | { state: "ready"; engine: PersonasEngine } | { state: "none"; engine: null };
const PEOPLE_PENDING: People = { state: "pending", engine: null };
const PEOPLE_NONE: People = { state: "none", engine: null };

function useReadyPeople(wsId: string): People {
  const [people, setPeople] = useState<People>(PEOPLE_PENDING);
  useEffect(() => {
    let alive = true;
    setPeople(PEOPLE_PENDING);
    void (async () => {
      try {
        const e = (await loadEngineHost()).personasEngine(wsId);
        const st = await e.status();
        if (alive) setPeople(st.state === "ready" ? { state: "ready", engine: e } : PEOPLE_NONE);
      } catch {
        // Off, signed out, offline: no people, nothing said.
        if (alive) setPeople(PEOPLE_NONE);
      }
    })();
    return () => { alive = false; };
  }, [wsId]);
  return people;
}

/** Every file id of a persona (all engine pages of 500). */
function personaFileIds(engine: PersonasEngine, personaId: string): Set<string> {
  const ids = new Set<string>();
  let cursor: string | null = null;
  try {
    do {
      const page = engine.personaPhotos(personaId, cursor, PERSONA_PAGE);
      for (const f of page.files) ids.add(f.file_id);
      cursor = page.next;
    } while (cursor);
  } catch {
    // The persona is gone (merged or removed): no photos.
  }
  return ids;
}

/**
 * A Personas listing row as a grid item. Its archive state is not known here,
 * so `archived` stays absent: no badge, and the menu offers no archive action.
 */
function personaItem(r: PhotoRow): SearchItem {
  const created = r.created_at ?? 0;
  return {
    id: r.id, name: r.name ?? "", size_bytes: r.size_bytes ?? 0, mime_type: r.mime_type ?? "", extension: r.extension ?? "",
    region: r.region ?? "", created_at: created, updated_at: r.updated_at ?? created,
    current_version: r.current_version ?? 1, lock_mode: r.lock_mode ?? "none", is_hidden: r.is_hidden ?? 0,
    uploaded_by: r.uploaded_by ?? "", uploader_name: null, share_count: 0, comment_count: 0, folder_id: r.folder_id,
    taken_at: Number(r.taken_at ?? created),
  } as unknown as SearchItem;
}

/** A person alone: that persona's photos, newest first, from this device only. */
async function personaOnly(wsId: string, ids: Set<string>): Promise<SearchItem[]> {
  const rows = await (await loadEngineHost()).personasPhotoRows(wsId);
  return [...ids]
    .map((id) => rows.get(id))
    .filter((r): r is PhotoRow => !!r)
    .map(personaItem)
    .sort((a, b) => b.taken_at - a.taken_at);
}

const asksServer = (p: ParsedAlbumQuery) => p.text !== "" || p.range !== null || p.countries.length > 0;

type Phase = { kind: "loading" } | { kind: "ready"; r: AlbumSearchResult } | { kind: "error" };

function countryLabel(code: string): string {
  try {
    return new Intl.DisplayNames([intlLocale("en") ?? "en"], { type: "region" }).of(code) ?? code;
  } catch {
    return code;
  }
}

export function PhotoSearch({ wsId, children }: { wsId: string; children: ReactNode }) {
  const t = useT();
  const { locale } = useLocale();
  const [params, setParams] = useSearchParams();
  const initial = useRef(params.get("q") ?? "").current;
  const peopleState = useReadyPeople(wsId);
  const engine = peopleState.engine;
  const people: PersonLookup | null = engine;

  const [text, setText] = useState(initial);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [active, setActive] = useState<{ raw: string; parsed: ParsedAlbumQuery } | null>(null);
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);

  const seq = useRef(0);
  const ctl = useRef<AbortController | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const parse = useCallback((raw: string) => parseAlbumQuery(raw, { locale, now: new Date(), people }), [locale, people]);
  // Timers and a held run read the newest engine and parser, never the ones of the render that set them.
  const peopleRef = useRef(peopleState);
  peopleRef.current = peopleState;
  const parseRef = useRef(parse);
  parseRef.current = parse;
  /** A run asked for while Personas had not answered yet; it goes once it has. */
  const held = useRef<string | null>(null);
  /** The cursor a page is being read for, so a second load-more for it does nothing. */
  const pagingCursor = useRef<string | null>(null);

  useEffect(() => () => {
    clearTimeout(timer.current);
    ctl.current?.abort();
    // An answer arriving after the page left sets nothing.
    seq.current++;
  }, []);

  /** Keeps (or drops) the query on the Photos route, leaving its other params alone. */
  const keepQuery = useCallback((q: string) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      if (q) next.set("q", q);
      else next.delete("q");
      return next;
    }, { replace: true });
  }, [setParams]);

  const run = useCallback(async (raw: string) => {
    const query = raw.trim();
    clearTimeout(timer.current);
    if (!query) return;
    const ppl = peopleRef.current;
    if (ppl.state === "pending") {
      // Wait for Personas: parsed now, a person's name would travel as q.
      held.current = query;
      ctl.current?.abort();
      seq.current++;
      setActive({ raw: query, parsed: { text: query, range: null, dateLabel: null, person: null, countries: [] } });
      setPhase({ kind: "loading" });
      setSuggestOpen(false);
      return;
    }
    held.current = null;
    pagingCursor.current = null;
    const eng = ppl.engine;
    const parsed = parseRef.current(query);
    ctl.current?.abort();
    const c = new AbortController();
    ctl.current = c;
    const my = ++seq.current;
    setActive({ raw: query, parsed });
    setPhase({ kind: "loading" });
    setLoadingMore(false);
    setSuggestOpen(false);
    keepQuery(query);
    try {
      let r: AlbumSearchResult;
      if (parsed.person && eng) {
        const ids = personaFileIds(eng, parsed.person.id);
        if (!asksServer(parsed)) {
          const items = await personaOnly(wsId, ids);
          if (my !== seq.current) return;
          r = { places: [], albums: [], items, nextCursor: null, content: CONTENT_NOT_ASKED };
        } else {
          const res = await searchAlbum(wsId, parsed, { idsOnly: true, signal: c.signal });
          if (my !== seq.current) return;
          r = { ...res, places: [], albums: [], items: res.items.filter((i) => ids.has(i.id)), nextCursor: null };
        }
      } else {
        r = await searchAlbum(wsId, parsed, { signal: c.signal });
      }
      if (my !== seq.current) return;
      setPhase({ kind: "ready", r });
    } catch {
      if (my !== seq.current) return;
      setPhase({ kind: "error" });
    }
  }, [wsId, keepQuery]);
  const runRef = useRef(run);
  runRef.current = run;

  // A run held while Personas was pending goes as soon as it has answered.
  useEffect(() => {
    if (peopleState.state !== "pending" && held.current) void runRef.current(held.current);
  }, [peopleState.state]);

  // A query kept on the route (coming back from a place page) runs once.
  useEffect(() => {
    if (initial.trim()) void runRef.current(initial);
  }, [initial]);

  const clear = useCallback(() => {
    clearTimeout(timer.current);
    ctl.current?.abort();
    seq.current++;
    held.current = null;
    pagingCursor.current = null;
    setText("");
    setActive(null);
    setSuggestOpen(false);
    setLoadingMore(false);
    keepQuery("");
  }, [keepQuery]);

  // The Photos tab (or anything else) dropping ?q from the route clears the
  // search; only a change from a query to none, so clear()'s own drop and
  // typing before a run (no ?q yet) do nothing here.
  const routeQ = params.get("q") ?? "";
  const lastRouteQ = useRef(routeQ);
  useEffect(() => {
    const before = lastRouteQ.current;
    lastRouteQ.current = routeQ;
    if (before && !routeQ) clear();
  }, [routeQ, clear]);

  const onChange = (value: string) => {
    setText(value);
    setSuggestOpen(true);
    clearTimeout(timer.current);
    if (held.current !== null) {
      // The held query is no longer what the field says: drop it.
      held.current = null;
      seq.current++;
      setActive(null);
    }
    const query = value.trim();
    if (!query) { clear(); return; }
    const p = parse(query);
    if ([...query].length >= MIN_CHARS || p.range || p.countries.length > 0 || p.person) {
      timer.current = setTimeout(() => { void runRef.current(query); }, SEARCH_DEBOUNCE_MS);
    }
  };

  const hasMore = phase.kind === "ready" && !!phase.r.nextCursor;
  const loadMore = useCallback(() => {
    if (phase.kind !== "ready" || !phase.r.nextCursor || loadingMore || !active) return;
    const cursor = phase.r.nextCursor;
    if (pagingCursor.current === cursor) return;
    pagingCursor.current = cursor;
    const my = seq.current;
    setLoadingMore(true);
    searchAlbum(wsId, active.parsed, { cursor, signal: ctl.current?.signal }).then(
      (res) => {
        if (my !== seq.current) return;
        pagingCursor.current = null;
        // Keep paging on next_cursor, never on page length; the first page's
        // content note stays (later pages do not ask content again).
        setPhase((p) => (p.kind === "ready" ? { kind: "ready", r: { ...p.r, items: mergeSearchItems(p.r.items, res.items), nextCursor: res.nextCursor } } : p));
        setLoadingMore(false);
      },
      () => {
        if (my !== seq.current) return;
        pagingCursor.current = null;
        setLoadingMore(false);
        toast.error(t("album.search.error"));
      },
    );
  }, [phase, loadingMore, active, wsId, t]);

  /** The rows just archived or unarchived from the menu: their badge and action follow. */
  const onArchived = useCallback((ids: string[], archived: boolean) => {
    const set = new Set(ids);
    setPhase((p) => (p.kind === "ready"
      ? { kind: "ready", r: { ...p.r, items: p.r.items.map((i) => (set.has(i.id) && i.archived !== undefined ? { ...i, archived } : i)) } }
      : p));
  }, []);

  // What we understood so far, shown as the person types.
  const draft = useMemo(() => (text.trim() ? parse(text.trim()) : null), [text, parse]);
  const personHits = useMemo(() => {
    if (!engine || !draft) return [];
    const last = text.trim().split(/\s+/).pop() ?? "";
    if ([...last].length < 2) return [];
    return engine.findByName(last, PEOPLE_SUGGESTIONS).filter((p) => p.name !== null && p.id !== draft.person?.id);
  }, [engine, draft, text]);

  const pickPerson = (name: string) => {
    const tokens = text.trim().split(/\s+/);
    tokens[tokens.length - 1] = name;
    const next = tokens.join(" ");
    setText(next);
    void run(next);
  };

  const understood = !!draft && (!!draft.person || !!draft.dateLabel || draft.countries.length > 0);
  // Never over the results of the text that ran.
  const showSuggest = suggestOpen && !!draft && text.trim() !== active?.raw && (personHits.length > 0 || understood);

  const chip = "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs hover:bg-[var(--color-bg-secondary)]";
  const field = (
    <div
      className="relative"
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setSuggestOpen(false); }}
    >
      <Search size={15} className="pointer-events-none absolute start-3 top-1/2 -translate-y-1/2 text-[var(--color-text-muted)]" aria-hidden="true" />
      <input
        type="search"
        data-album-search-input
        value={text}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setSuggestOpen(true)}
        onKeyDown={(e) => {
          if (e.key === "Enter") { e.preventDefault(); void run(text); }
          if (e.key === "Escape") setSuggestOpen(false);
        }}
        placeholder={t("album.search.placeholder")}
        aria-label={t("album.search.label")}
        dir="auto"
        className="h-9 w-full rounded-lg border bg-[var(--color-bg)] ps-9 pe-9 text-sm text-[var(--color-text)] outline-none placeholder:text-[var(--color-text-muted)] focus-visible:ring-2 focus-visible:ring-[var(--color-primary)] [&::-webkit-search-cancel-button]:hidden"
        style={{ borderColor: "var(--color-border)" }}
      />
      {text && (
        <button
          type="button"
          data-album-search-clear
          onClick={clear}
          aria-label={t("album.search.clear")}
          className="absolute end-1.5 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-md text-[var(--color-text-muted)] hover:bg-[var(--color-bg-secondary)] hover:text-[var(--color-text)]"
        >
          <X size={14} aria-hidden="true" />
        </button>
      )}
      {showSuggest && draft && (
        <div
          data-testid="search-suggestions"
          className="absolute inset-x-0 top-full z-30 mt-1 flex flex-col gap-2 rounded-lg border bg-[var(--color-bg)] p-2 text-sm shadow-lg"
          style={{ borderColor: "var(--color-border)" }}
        >
          {understood && (
            <div className="flex flex-wrap gap-1.5">
              {draft.person && (
                <button type="button" data-testid="person-chip" onClick={() => void run(text)} className={chip} style={{ borderColor: "var(--color-border)" }}>
                  <User size={13} aria-hidden="true" /> <span dir="auto">{t("album.search.withPerson", { name: draft.person.name })}</span>
                </button>
              )}
              {draft.dateLabel && (
                <button type="button" data-testid="date-chip" onClick={() => void run(text)} className={chip} style={{ borderColor: "var(--color-border)" }}>
                  <CalendarDays size={13} aria-hidden="true" /> {draft.dateLabel}
                </button>
              )}
              {draft.countries.map((cc) => (
                <button key={cc} type="button" data-testid={`country-chip-${cc}`} onClick={() => void run(text)} className={chip} style={{ borderColor: "var(--color-border)" }}>
                  <Globe size={13} aria-hidden="true" /> {countryLabel(cc)}
                </button>
              ))}
            </div>
          )}
          {personHits.length > 0 && (
            <div className="flex flex-col">
              <p className="m-0 px-2 pb-1 text-[11px] font-semibold uppercase tracking-wide text-[var(--color-text-muted)]">{t("album.label.people")}</p>
              {personHits.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  data-testid={`person-suggestion-${p.id}`}
                  onClick={() => pickPerson(p.name!)}
                  className="flex items-center gap-2 rounded-md px-2 py-1.5 text-start hover:bg-[var(--color-bg-secondary)]"
                >
                  <User size={14} className="text-[var(--color-text-muted)]" aria-hidden="true" /> <span dir="auto">{p.name}</span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );

  if (!active) {
    return (
      <>
        {field}
        {children}
      </>
    );
  }

  let body: ReactNode;
  if (phase.kind === "loading") {
    body = (
      <div data-album-search-loading className="grid grid-cols-[repeat(auto-fill,minmax(112px,1fr))] gap-1" aria-busy="true">
        {Array.from({ length: 12 }, (_, i) => <div key={i} className="aspect-square animate-pulse rounded-[7px] bg-[var(--color-bg-tertiary)]" />)}
      </div>
    );
  } else if (phase.kind === "error") {
    body = <BodyError title={t("album.error.weCouldNotSearchRightNow")} message={t("album.error.yourPhotosAreStillHereTryAgain")} onRetry={() => void run(active.raw)} />;
  } else {
    const { places, albums, items, content } = phase.r;
    const groups: SearchGroup[] = [{ key: "search", label: null, files: items }];
    body = (
      <div className="flex flex-col gap-6">
        <ContentNote content={content} />
        {places.length > 0 && (
          <ResultRow title={t("album.label.places")}>
            {places.map((p) => (
              <ResultCard
                key={p.key}
                testId={`search-place-${p.key}`}
                to={`/album/search/place/${encodeURIComponent(p.key)}`}
                state={{ q: active.raw }}
                coverId={p.cover_file_id}
                pin
                title={p.name}
                subtitle={`${p.name !== p.country ? `${p.country} · ` : ""}${plural(copyKind("media"), p.count)}`}
              />
            ))}
          </ResultRow>
        )}
        {albums.length > 0 && (
          <ResultRow title={t("album.label.albums")}>
            {albums.map((a) => (
              <ResultCard
                key={a.id}
                testId={`search-album-${a.id}`}
                to={`/album/${encodeURIComponent(a.id)}`}
                coverId={a.cover?.file_id ?? null}
                title={a.title}
                subtitle={plural(copyKind("media"), a.count)}
              />
            ))}
          </ResultRow>
        )}
        {items.length === 0 && !hasMore ? (
          <EmptyState
            data-album-search-empty=""
            icon={SearchX}
            cards="photos"
            title={t("album.search.noResults", { query: active.raw })}
            body={t("album.empty.tryAnotherWordAPlaceOrAPersonsName")}
          />
        ) : (
          <div>
            <SearchGrid wsId={wsId} groups={groups} onArchived={onArchived} onChanged={() => void run(active.raw)} />
            <LoadMore hasMore={hasMore} isLoadingMore={loadingMore} loadMore={loadMore} />
          </div>
        )}
      </div>
    );
  }

  return (
    <>
      {field}
      {body}
    </>
  );
}

function ResultRow({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="m-0 text-base font-semibold">{title}</h2>
      <div className="flex gap-3 overflow-x-auto pb-1">{children}</div>
    </section>
  );
}

function ResultCard({ to, state, coverId, title, subtitle, testId, pin }: {
  to: string; state?: unknown; coverId: string | null; title: string; subtitle: string; testId: string; pin?: boolean;
}) {
  return (
    <Link
      to={to}
      state={state}
      data-testid={testId}
      className="flex w-36 shrink-0 flex-col gap-1.5 rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--color-primary)]"
    >
      <span className="relative block aspect-[4/3] overflow-hidden rounded-lg bg-[var(--color-bg-tertiary)]">
        {coverId && <FilePreviewImage fileId={coverId} fileName="" size={256} className="h-full w-full object-cover" fallback={null} />}
        {pin && <MapPin size={15} className="absolute bottom-2 start-2 text-white drop-shadow" aria-hidden="true" />}
      </span>
      <span className="truncate text-sm font-medium" dir="auto">{title}</span>
      <span className="truncate text-xs text-[var(--color-text-secondary)] tabular-nums" dir="auto">{subtitle}</span>
    </Link>
  );
}

/**
 * What to say about the AI content part: "still reading" while photos wait
 * to be read; the Settings link only for someone who may switch AI search on
 * when it is off; a quiet note when it is busy. Nothing for a plan without
 * it, a failure, or "not asked".
 */
function ContentNote({ content }: { content: SearchContent }) {
  const t = useT();
  const notes: ReactNode[] = [];
  if (content.indexing_pending > 0) {
    notes.push(<p key="reading" data-testid="still-reading" className="m-0">{t("album.search.stillReading", { count: content.indexing_pending })}</p>);
  }
  if (content.reason === "off" && content.can_enable) {
    notes.push(
      <Link key="enable" to={AI_SEARCH_SETTINGS} data-testid="enable-content" className="inline-flex w-fit items-center gap-1.5 font-medium text-[var(--color-primary)] hover:underline">
        <Sparkles size={14} aria-hidden="true" /> {t("album.search.enableContent")}
      </Link>,
    );
  }
  if (content.reason === "busy") notes.push(<p key="busy" data-testid="content-busy" className="m-0">{t("album.search.busy")}</p>);
  if (notes.length === 0) return null;
  return <div className="flex flex-col gap-1.5 text-[13px] text-[var(--color-text-secondary)]">{notes}</div>;
}
