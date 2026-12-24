import { describe, it, expect, vi, beforeEach } from "vitest";

// One mock per verb, all feeding one call log, so a test reads path, method and body in order.
const apiMock = vi.fn();
vi.mock("@/lib/api-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-client")>();
  const verb = (method: string) => (path: string, body?: unknown) => apiMock(path, method, body);
  return {
    ...actual,
    api: { get: (path: string, signal?: AbortSignal) => apiMock(path, "GET", undefined, signal), post: verb("POST"), put: verb("PUT"), patch: verb("PATCH"), delete: verb("DELETE") },
  };
});

const { ApiError } = await import("@/lib/api-client");
const A = await import("./album-api");

const refuse = (status: number, data: Record<string, unknown>) => new ApiError(String(data.error ?? ""), status, data);

beforeEach(() => {
  apiMock.mockReset();
  apiMock.mockResolvedValue({ ok: true });
});

const call = (i = 0) => {
  const [path, method, body] = apiMock.mock.calls[i] as [string, string, unknown];
  return { path, method, body };
};

describe('album-api paths and bodies', () => {
  it('listAlbums reads GET /api/albums with the workspace in the query', async () => {
    apiMock.mockResolvedValue({ ok: true, albums: [{ id: 'alb_1' }] });
    expect(await A.listAlbums('ws_1')).toEqual([{ id: 'alb_1' }]);
    expect(call()).toEqual({ path: '/api/albums?workspace_id=ws_1', method: 'GET', body: undefined });
  });

  it('createAlbum posts title, description and file_ids, leaving out what is not given', async () => {
    apiMock.mockResolvedValue({ ok: true, album: { id: 'alb_1' } });
    expect(await A.createAlbum('ws_1', { title: 'Trip', fileIds: ['f1'] })).toEqual({ id: 'alb_1' });
    expect(call()).toEqual({ path: '/api/albums', method: 'POST', body: { workspace_id: 'ws_1', title: 'Trip', file_ids: ['f1'] } });
    await A.createAlbum('ws_1', { title: 'B', description: 'd', fileIds: [] });
    expect(call(1).body).toEqual({ workspace_id: 'ws_1', title: 'B', description: 'd' });
  });

  it('createAlbum sends layout only when given; updateAlbum passes it through', async () => {
    apiMock.mockResolvedValue({ ok: true, album: { id: 'alb_1' } });
    await A.createAlbum('ws_1', { title: 'T', layout: 'story' });
    expect(call().body).toEqual({ workspace_id: 'ws_1', title: 'T', layout: 'story' });
    await A.createAlbum('ws_1', { title: 'T' });
    expect(call(1).body).not.toHaveProperty('layout');
    await A.updateAlbum('ws_1', 'alb_1', { layout: 'board' });
    expect(call(2)).toEqual({ path: '/api/albums/alb_1', method: 'PATCH', body: { workspace_id: 'ws_1', layout: 'board' } });
  });

  it('captions: list and put', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, captions: [{ day: '2026-01-02', caption: 'Hi' }] });
    expect(await A.listAlbumCaptions('ws_1', 'alb_1')).toEqual([{ day: '2026-01-02', caption: 'Hi' }]);
    expect(call()).toEqual({ path: '/api/albums/alb_1/captions?workspace_id=ws_1', method: 'GET', body: undefined });
    apiMock.mockResolvedValueOnce({ ok: true });
    await A.putAlbumCaption('ws_1', 'alb_1', '2026-01-02', 'Hello');
    expect(call(1)).toEqual({ path: '/api/albums/alb_1/captions/2026-01-02', method: 'PUT', body: { workspace_id: 'ws_1', caption: 'Hello' } });
  });

  it('getAlbumPlaces maps no_location to noLocation', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, sections: [{ key: 'a' }], no_location: [{ id: 'f1' }], truncated: true });
    expect(await A.getAlbumPlaces('ws_1', 'alb_1', -60)).toEqual({ sections: [{ key: 'a' }], noLocation: [{ id: 'f1' }], truncated: true });
    expect(call().path).toBe('/api/albums/alb_1/places?workspace_id=ws_1&tz_offset=-60');
    apiMock.mockResolvedValueOnce({ ok: true });
    expect(await A.getAlbumPlaces('ws_1', 'alb_1', 0)).toEqual({ sections: [], noLocation: [], truncated: false });
  });

  it('getAlbum, updateAlbum and deleteAlbum use the album id path', async () => {
    apiMock.mockResolvedValue({ ok: true, album: { id: 'a b' }, access: 'owner', members: [], home_folder: { id: 'fo', state: 'ok', can_upload: true, reason: null } });
    const detail = await A.getAlbum('ws_1', 'a b');
    expect(detail.access).toBe('owner');
    expect(detail.home_folder.state).toBe('ok');
    expect(call().path).toBe('/api/albums/a%20b?workspace_id=ws_1');

    await A.updateAlbum('ws_1', 'alb_1', { title: 'New' });
    expect(call(1)).toEqual({ path: '/api/albums/alb_1', method: 'PATCH', body: { workspace_id: 'ws_1', title: 'New' } });

    await A.deleteAlbum('ws_1', 'alb_1', true);
    expect(call(2)).toEqual({ path: '/api/albums/alb_1?workspace_id=ws_1&keep_folder=1', method: 'DELETE', body: undefined });
    await A.deleteAlbum('ws_1', 'alb_1', false);
    expect(call(3).path).toBe('/api/albums/alb_1?workspace_id=ws_1&keep_folder=0');
  });

  it('items, members and home folder writes', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, added: 2 });
    expect(await A.addAlbumItems('ws_1', 'alb_1', ['f1', 'f2'])).toBe(2);
    expect(call()).toEqual({ path: '/api/albums/alb_1/items', method: 'POST', body: { workspace_id: 'ws_1', file_ids: ['f1', 'f2'] } });

    apiMock.mockResolvedValueOnce({ ok: true, removed: 1 });
    expect(await A.removeAlbumItems('ws_1', 'alb_1', ['f1'])).toBe(1);
    expect(call(1)).toEqual({ path: '/api/albums/alb_1/items', method: 'DELETE', body: { workspace_id: 'ws_1', file_ids: ['f1'] } });

    await A.setAlbumMembers('ws_1', 'alb_1', [{ principal_type: 'workspace', principal_id: 'ws_1', role: 'viewer' }]);
    expect(call(2)).toEqual({
      path: '/api/albums/alb_1/members', method: 'PUT',
      body: { workspace_id: 'ws_1', members: [{ principal_type: 'workspace', principal_id: 'ws_1', role: 'viewer' }] },
    });

    apiMock.mockResolvedValueOnce({ ok: true, home_folder_id: 'fo_2' });
    expect(await A.ensureAlbumHomeFolder('ws_1', 'alb_1')).toBe('fo_2');
    expect(call(3)).toEqual({ path: '/api/albums/alb_1/home-folder', method: 'POST', body: { workspace_id: 'ws_1' } });
  });

  it('setAlbumMembers sends the list the edit started from only when it is given, and answers what was stored', async () => {
    const [can, dee] = [{ principal_type: 'user' as const, principal_id: 'can', role: 'viewer' as const }, { principal_type: 'user' as const, principal_id: 'dee', role: 'editor' as const }];
    const sent = (i: number) => JSON.parse(JSON.stringify(call(i).body)) as object;
    apiMock.mockResolvedValueOnce({ ok: true, members: [dee] });
    expect(await A.setAlbumMembers('ws_1', 'alb_1', [can, dee], [can])).toEqual([dee]);
    expect(sent(0)).toEqual({ workspace_id: 'ws_1', members: [can, dee], base: [can] });
    // An empty list is a list: "nobody was on it" is not the same as "not told".
    await A.setAlbumMembers('ws_1', 'alb_1', [can], []);
    expect(sent(1)).toEqual({ workspace_id: 'ws_1', members: [can], base: [] });
    // An answer that carries no list says nothing about who is on the album.
    apiMock.mockResolvedValueOnce({ ok: true });
    expect(await A.setAlbumMembers('ws_1', 'alb_1', [can])).toBeNull();
    expect('base' in sent(2)).toBe(false);
  });

  it('removeAlbumItems throws InHomeFolderError with the file ids on a 409 in_home_folder', async () => {
    apiMock.mockRejectedValueOnce(refuse(409, { error: 'in_home_folder', file_ids: ['f1', 'f3'] }));
    const err = await A.removeAlbumItems('ws_1', 'alb_1', ['f1', 'f2', 'f3']).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(A.InHomeFolderError);
    expect((err as InstanceType<typeof A.InHomeFolderError>).fileIds).toEqual(['f1', 'f3']);
  });

  it('removeAlbumItems rethrows any other failure untouched', async () => {
    const other = refuse(404, { error: 'not_found' });
    apiMock.mockRejectedValueOnce(other);
    await expect(A.removeAlbumItems('ws_1', 'alb_1', ['f1'])).rejects.toBe(other);
  });

  it('fileAlbums, archive, former members and takeover', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, albums: [{ id: 'alb_1', title: 'T' }] });
    expect(await A.fileAlbums('ws_1', 'fi_1')).toEqual([{ id: 'alb_1', title: 'T' }]);
    expect(call().path).toBe('/api/files/fi_1/albums?workspace_id=ws_1');

    apiMock.mockResolvedValueOnce({ ok: true, changed: 3 });
    expect(await A.archivePhotos('ws_1', ['a', 'b', 'c'])).toBe(3);
    expect(call(1)).toEqual({ path: '/api/photos/archive', method: 'POST', body: { workspace_id: 'ws_1', file_ids: ['a', 'b', 'c'] } });

    apiMock.mockResolvedValueOnce({ ok: true, changed: 1 });
    expect(await A.unarchivePhotos('ws_1', ['a'])).toBe(1);
    expect(call(2)).toEqual({ path: '/api/photos/archive', method: 'DELETE', body: { workspace_id: 'ws_1', file_ids: ['a'] } });

    apiMock.mockResolvedValueOnce({ ok: true, albums: [] });
    expect(await A.listFormerMemberAlbums('ws_1')).toEqual([]);
    expect(call(3).path).toBe('/api/albums/former-members?workspace_id=ws_1');

    await A.takeoverAlbum('ws_1', 'alb_1');
    expect(call(4)).toEqual({ path: '/api/albums/alb_1/takeover', method: 'POST', body: { workspace_id: 'ws_1' } });
  });

  describe('500 ids per request', () => {
    const many = Array.from({ length: 501 }, (_, i) => `f${i}`);
    const bodies = () => apiMock.mock.calls.map((_, i) => call(i));

    it('addAlbumItems sends 501 ids as 500 + 1 and sums what was added', async () => {
      apiMock.mockResolvedValueOnce({ ok: true, added: 500 }).mockResolvedValueOnce({ ok: true, added: 1 });
      expect(await A.addAlbumItems('ws_1', 'alb_1', many)).toBe(501);
      expect(bodies().map((c) => c.body.file_ids.length)).toEqual([500, 1]);
      expect(bodies().flatMap((c) => c.body.file_ids)).toEqual(many);
    });

    it('archive and unarchive go out in two requests', async () => {
      await A.archivePhotos('ws_1', many);
      await A.unarchivePhotos('ws_1', many);
      expect(bodies().map((c) => [c.method, c.body.file_ids.length])).toEqual([['POST', 500], ['POST', 1], ['DELETE', 500], ['DELETE', 1]]);
    });

    it('createAlbum makes the album with 500 and adds the 501st', async () => {
      apiMock.mockResolvedValueOnce({ ok: true, album: { id: 'alb_9' } });
      await A.createAlbum('ws_1', { title: 'Big', fileIds: many });
      expect(bodies().map((c) => [c.path, c.body.file_ids.length])).toEqual([['/api/albums', 500], ['/api/albums/alb_9/items', 1]]);
      expect(call(1).body.file_ids).toEqual(['f500']);
    });

    it('removeAlbumItems chunks, removes the rest of a refused chunk, and names only the home-folder ids', async () => {
      apiMock
        .mockRejectedValueOnce(refuse(409, { error: 'in_home_folder', file_ids: ['f3'] }))
        .mockResolvedValueOnce({ ok: true, removed: 499 })
        .mockResolvedValueOnce({ ok: true, removed: 1 });
      const err = await A.removeAlbumItems('ws_1', 'alb_1', many).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(A.InHomeFolderError);
      expect((err as InstanceType<typeof A.InHomeFolderError>).fileIds).toEqual(['f3']);
      const sent = bodies().map((c) => c.body.file_ids as string[]);
      expect(sent.map((x) => x.length)).toEqual([500, 499, 1]);
      expect(sent[1]).not.toContain('f3');
    });
  });
});

describe('album-api Places', () => {
  it('listPlaceTrips reads GET /api/albums/places with the workspace and the zone', async () => {
    apiMock.mockResolvedValue({ ok: true, trips: [{ id: '1-2' }] });
    expect(await A.listPlaceTrips('ws_1', 180)).toEqual({ trips: [{ id: '1-2' }], truncated: false });
    expect(call()).toEqual({ path: '/api/albums/places?workspace_id=ws_1&tz_offset=180', method: 'GET', body: undefined });
  });

  it('listPlaceTrips answers [] when the server sends no trips', async () => {
    apiMock.mockResolvedValue({ ok: true });
    expect(await A.listPlaceTrips('ws_1', 0)).toEqual({ trips: [], truncated: false });
  });

  it('listPlaceTrips passes truncated through', async () => {
    apiMock.mockResolvedValue({ ok: true, trips: [], truncated: true });
    expect((await A.listPlaceTrips('ws_1', 0)).truncated).toBe(true);
  });

  it('isAlbumNotEnabled is true only for a 404 album_not_enabled', () => {
    expect(A.isAlbumNotEnabled(refuse(404, { error: 'album_not_enabled' }))).toBe(true);
    expect(A.isAlbumNotEnabled(refuse(404, { error: 'Trip not found' }))).toBe(false);
    expect(A.isAlbumNotEnabled(refuse(403, { error: 'album_not_enabled' }))).toBe(false);
    expect(A.isAlbumNotEnabled(new Error('x'))).toBe(false);
  });

  it('getPlaceTrip reads GET /api/albums/places/trip with the trip id', async () => {
    apiMock.mockResolvedValue({ ok: true, trip: { id: '10-20' }, sections: [{ key: 'k', items: [] }] });
    expect(await A.getPlaceTrip('ws_1', '10-20', -300)).toEqual({ trip: { id: '10-20' }, sections: [{ key: 'k', items: [] }] });
    expect(call().path).toBe('/api/albums/places/trip?workspace_id=ws_1&id=10-20&tz_offset=-300');
  });
});

describe('album-api search', () => {
  const parsed = (over: Partial<import('./album-search-query').ParsedAlbumQuery> = {}) => ({
    text: 'beach', range: null, dateLabel: null, person: null, countries: [], ...over,
  });
  const SEARCH = {
    ok: true,
    places: [{ key: 'cc:TR', name: 'Türkiye', country_code: 'TR', country: 'Türkiye', count: 2, cover_file_id: 'f1' }],
    albums: [{ id: 'alb_1', title: 'Beach' }],
    items: [{ id: 'f1', archived: true, match: 'content' }],
    next_cursor: 'c2',
    content: { available: true, partial: false, indexing_pending: 3, reason: null, can_enable: false },
  };

  it('searchAlbum sends only workspace_id, q, from, to, tz_offset and cc; never the person', async () => {
    apiMock.mockResolvedValueOnce(SEARCH);
    const p = parsed({ range: { from: 10, to: 20 }, countries: ['TR'], person: { id: 'per_9', name: 'Anna' } });
    const out = await A.searchAlbum('ws_1', p, { tzOffset: 60 });
    const { path, method } = call();
    expect(method).toBe('GET');
    expect(path.startsWith('/api/albums/search?')).toBe(true);
    const params = new URLSearchParams(path.split('?')[1]);
    expect([...params.keys()].sort()).toEqual(['cc', 'from', 'q', 'to', 'tz_offset', 'workspace_id']);
    expect(Object.fromEntries(params)).toEqual({ workspace_id: 'ws_1', q: 'beach', from: '10', to: '20', tz_offset: '60', cc: 'TR' });
    expect(path).not.toMatch(/Anna|per_9|file_ids/);
    expect(out).toEqual({ places: SEARCH.places, albums: SEARCH.albums, items: SEARCH.items, nextCursor: 'c2', content: SEARCH.content });
  });

  it('searchAlbum passes cursor, ids_only and the abort signal', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, items: [], content: { available: false, reason: null, can_enable: false, indexing_pending: 0 } });
    const ctl = new AbortController();
    const out = await A.searchAlbum('ws_1', parsed(), { cursor: 'abc', idsOnly: true, signal: ctl.signal, tzOffset: 0 });
    const [path, , , signal] = apiMock.mock.calls[0] as [string, string, unknown, AbortSignal];
    const params = new URLSearchParams(path.split('?')[1]);
    expect(params.get('cursor')).toBe('abc');
    expect(params.get('ids_only')).toBe('1');
    expect(signal).toBe(ctl.signal);
    expect(out.places).toEqual([]);
    expect(out.albums).toEqual([]);
    expect(out.nextCursor).toBeNull();
  });

  it('searchAlbum without content says not asked', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, items: [] });
    expect((await A.searchAlbum('ws_1', parsed(), { tzOffset: 0 })).content).toEqual(A.CONTENT_NOT_ASKED);
  });

  it('searchAlbumPlace reads one place page by key and cursor', async () => {
    apiMock.mockResolvedValueOnce({ ok: true, place: { key: '12', name: 'Kaş', country_code: 'TR', country: 'Türkiye' }, items: [{ id: 'a', archived: false }], next_cursor: 'n', truncated: false });
    const out = await A.searchAlbumPlace('ws_1', 'cc:TR', 'cur', 120);
    const params = new URLSearchParams(call().path.split('?')[1]);
    expect(call().path.startsWith('/api/albums/search/place?')).toBe(true);
    expect(Object.fromEntries(params)).toEqual({ workspace_id: 'ws_1', key: 'cc:TR', tz_offset: '120', cursor: 'cur' });
    expect(out).toEqual({ place: { key: '12', name: 'Kaş', country_code: 'TR', country: 'Türkiye' }, items: [{ id: 'a', archived: false }], nextCursor: 'n', truncated: false });
  });

  it('mergeSearchItems drops ids already shown, keeping order', () => {
    const it = (id: string) => ({ id }) as unknown as import('./album-api').SearchItem;
    expect(A.mergeSearchItems([it('a'), it('b')], [it('b'), it('c'), it('a'), it('d'), it('c')]).map((x) => x.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('isAlbumSearchOff is true for a 404 album_not_enabled or album_search_not_enabled only', () => {
    expect(A.isAlbumSearchOff(refuse(404, { error: 'album_not_enabled' }))).toBe(true);
    expect(A.isAlbumSearchOff(refuse(404, { error: 'album_search_not_enabled' }))).toBe(true);
    expect(A.isAlbumSearchOff(refuse(404, { error: 'Invalid place' }))).toBe(false);
    expect(A.isAlbumSearchOff(refuse(429, { error: 'album_search_not_enabled' }))).toBe(false);
    expect(A.isAlbumSearchOff(new Error('x'))).toBe(false);
  });
});

describe('album-api Memories', () => {
  it('getMemories sends the viewer zone and local date, and passes memories_off and cards through', async () => {
    apiMock.mockResolvedValue({ ok: true, memories_off: false, cards: [{ key: 'otd:2023-12-09' }] });
    expect(await A.getMemories('ws_1', { tzOffset: 180, date: '2026-12-09' })).toEqual({ memories_off: false, cards: [{ key: 'otd:2023-12-09' }] });
    expect(call()).toEqual({ path: '/api/albums/memories?workspace_id=ws_1&tz_offset=180&date=2026-12-09', method: 'GET', body: undefined });
  });

  it('getMemories defaults to this device zone and local date', async () => {
    apiMock.mockResolvedValue({ ok: true, memories_off: true, cards: [] });
    expect(await A.getMemories('ws_1')).toEqual({ memories_off: true, cards: [] });
    const p = new URLSearchParams(call().path.split('?')[1]);
    expect(p.get('tz_offset')).toBe(String(-new Date().getTimezoneOffset()));
    expect(p.get('date')).toBe(A.localDateParam());
  });

  it('localDateParam is the local calendar day, zero padded', () => {
    expect(A.localDateParam(new Date(2027, 0, 2, 23, 30))).toBe('2027-01-02');
    expect(A.localDateParam(new Date(2026, 11, 9, 0, 5))).toBe('2026-12-09');
  });

  it('getMemoryItems names the key, zone and date', async () => {
    apiMock.mockResolvedValue({ ok: true, card: { key: 'trip:1-2' }, items: [{ id: 'f1' }] });
    expect(await A.getMemoryItems('ws_1', 'trip:1-2', { tzOffset: -300, date: '2026-12-08' })).toEqual({ card: { key: 'trip:1-2' }, items: [{ id: 'f1' }] });
    expect(call().path).toBe('/api/albums/memories/items?workspace_id=ws_1&key=trip%3A1-2&tz_offset=-300&date=2026-12-08');
  });

  it('dismissMemory posts and undismissMemory deletes the key', async () => {
    await A.dismissMemory('ws_1', 'day:12-09');
    await A.undismissMemory('ws_1', 'otd:2023-12-09');
    expect(call(0)).toEqual({ path: '/api/albums/memories/dismiss', method: 'POST', body: { workspace_id: 'ws_1', key: 'day:12-09' } });
    expect(call(1)).toEqual({ path: '/api/albums/memories/dismiss', method: 'DELETE', body: { workspace_id: 'ws_1', key: 'otd:2023-12-09' } });
  });

  it('hideFromMemories and unhideFromMemories send the ids, 500 per request', async () => {
    const ids = Array.from({ length: 501 }, (_, i) => `f${i}`);
    await A.hideFromMemories('ws_1', ids);
    expect(apiMock).toHaveBeenCalledTimes(2);
    expect(call(0)).toMatchObject({ path: '/api/albums/memories/hidden-files', method: 'POST' });
    expect((call(0).body as { file_ids: string[] }).file_ids).toHaveLength(500);
    expect(call(1).body).toEqual({ workspace_id: 'ws_1', file_ids: ['f500'] });
    await A.unhideFromMemories('ws_1', ['f1']);
    expect(call(2)).toEqual({ path: '/api/albums/memories/hidden-files', method: 'DELETE', body: { workspace_id: 'ws_1', file_ids: ['f1'] } });
  });

  it('getMemoryPrefs reads the lists and setMemoriesOff puts the switch', async () => {
    apiMock.mockResolvedValue({ ok: true, memories_off: true, hidden_days: ['12-09'], dismissed: [{ key: 'month:2026-11', created_at: 1 }], hidden_files: [{ id: 'f1' }] });
    expect(await A.getMemoryPrefs('ws_1')).toEqual({ memories_off: true, hidden_days: ['12-09'], dismissed: [{ key: 'month:2026-11', created_at: 1 }], hidden_files: [{ id: 'f1' }] });
    expect(call().path).toBe('/api/albums/memories/prefs?workspace_id=ws_1');
    await A.setMemoriesOff('ws_1', false);
    expect(call(1)).toEqual({ path: '/api/albums/memories/prefs', method: 'PUT', body: { workspace_id: 'ws_1', memories_off: false } });
  });

  it('getMemoryPrefs answers empty lists when the server leaves them out', async () => {
    apiMock.mockResolvedValue({ ok: true, memories_off: false });
    expect(await A.getMemoryPrefs('ws_1')).toEqual({ memories_off: false, hidden_days: [], dismissed: [], hidden_files: [] });
  });

  it('isForbidden is a 403 only', () => {
    expect(A.isForbidden(refuse(403, { error: 'no' }))).toBe(true);
    expect(A.isForbidden(refuse(429, { error: 'slow' }))).toBe(false);
    expect(A.isForbidden(new Error('x'))).toBe(false);
  });
});

describe('album share links', () => {
  it('listAlbumLinks reads the album links with the workspace in the query', async () => {
    apiMock.mockResolvedValue({ ok: true, links: [{ id: 'sl_1' }] });
    expect(await A.listAlbumLinks('ws_1', 'alb_1')).toEqual([{ id: 'sl_1' }]);
    expect(call()).toEqual({ path: '/api/albums/alb_1/links?workspace_id=ws_1', method: 'GET', body: undefined });
    apiMock.mockResolvedValue({ ok: true });
    expect(await A.listAlbumLinks('ws_1', 'alb_1')).toEqual([]);
  });

  it('createAlbumLink posts the options with the workspace and returns the link', async () => {
    apiMock.mockResolvedValue({ ok: true, link: { id: 'sl_1' } });
    expect(await A.createAlbumLink('ws_1', 'alb_1', { strip_metadata: true, comments_on: false })).toEqual({ id: 'sl_1' });
    expect(call()).toEqual({ path: '/api/albums/alb_1/links', method: 'POST', body: { workspace_id: 'ws_1', strip_metadata: true, comments_on: false } });
  });

  it('updateAlbumLink patches one link', async () => {
    apiMock.mockResolvedValue({ ok: true, link: { id: 'sl_1' } });
    await A.updateAlbumLink('ws_1', 'alb_1', 'sl_1', { show_places: true, strip_metadata: false });
    expect(call()).toEqual({ path: '/api/albums/alb_1/links/sl_1', method: 'PATCH', body: { workspace_id: 'ws_1', show_places: true, strip_metadata: false } });
  });

  it('revokeAlbumLink posts to the share revoke route', async () => {
    await A.revokeAlbumLink('sl_1');
    expect(call()).toEqual({ path: '/api/shares/sl_1/revoke', method: 'POST', body: undefined });
  });

  it('listLinkComments passes file_id and the before cursor only when given', async () => {
    apiMock.mockResolvedValue({ ok: true, comments: [{ id: 'c1' }], older_cursor: 'n' });
    expect(await A.listLinkComments('ws_1', 'alb_1', 'sl_1', { fileId: 'any', before: 'x' })).toEqual({ comments: [{ id: 'c1' }], older_cursor: 'n' });
    expect(call().path).toBe('/api/albums/alb_1/links/sl_1/comments?workspace_id=ws_1&file_id=any&before=x');
    apiMock.mockResolvedValue({ ok: true });
    expect(await A.listLinkComments('ws_1', 'alb_1', 'sl_1')).toEqual({ comments: [], older_cursor: null });
    expect(call(1).path).toBe('/api/albums/alb_1/links/sl_1/comments?workspace_id=ws_1');
  });

  it('deleteLinkComment deletes one comment', async () => {
    await A.deleteLinkComment('ws_1', 'alb_1', 'sl_1', 'c1');
    expect(call()).toEqual({ path: '/api/albums/alb_1/links/sl_1/comments/c1?workspace_id=ws_1', method: 'DELETE', body: { workspace_id: 'ws_1' } });
  });

  it('setVisitorBlocked posts to block and deletes to unblock', async () => {
    await A.setVisitorBlocked('ws_1', 'alb_1', 'sl_1', 'v1', true);
    expect(call()).toEqual({ path: '/api/albums/alb_1/links/sl_1/visitors/v1/block', method: 'POST', body: { workspace_id: 'ws_1' } });
    await A.setVisitorBlocked('ws_1', 'alb_1', 'sl_1', 'v1', false);
    expect(call(1)).toEqual({ path: '/api/albums/alb_1/links/sl_1/visitors/v1/block?workspace_id=ws_1', method: 'DELETE', body: { workspace_id: 'ws_1' } });
  });

  it('has no reply call on desktop', () => {
    expect((A as Record<string, unknown>).replyLinkComment).toBeUndefined();
  });

  it('isLinkLimit is the 409 limit refusal only', () => {
    expect(A.isLinkLimit(refuse(409, { error: 'This album has reached its limit of 20 links.' }))).toBe(true);
    expect(A.isLinkLimit(refuse(409, { error: 'Revoked' }))).toBe(false);
    expect(A.isLinkLimit(refuse(400, { error: 'limit' }))).toBe(false);
  });
});
