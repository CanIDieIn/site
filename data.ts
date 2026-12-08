import fs from "node:fs";
import path from "node:path";

// Load the IGDB keys from .env using Node's built-in loader. Variables already
// set in the environment win, and a missing file is fine, so the keys can
// also be supplied directly, for example by a CI job.
if (fs.existsSync(".env")) process.loadEnvFile(".env");

const CLIENT_KEY = process.env.IGDB_CLIENT_KEY!;
const CLIENT_SECRET = process.env.IGDB_CLIENT_SECRET!;

export const getAuthToken = async (): Promise<string> => {
  try {
    const result = await fetch(`https://id.twitch.tv/oauth2/token`, {
      headers: { "content-type": "application/x-www-form-urlencoded" },
      method: "POST",
      body: new URLSearchParams({
        client_id: CLIENT_KEY,
        client_secret: CLIENT_SECRET,
        grant_type: "client_credentials",
      }),
    });
    const { access_token } = await result.json();
    return access_token;
  } catch (err) {
    if (err instanceof Error) {
      throw new Error(err.message);
    }
    return "";
  }
};

// Records may carry extra custom fields, which are always preserved.
export type Game = {
  id: number;
  name: string;
  slug?: string;
  released?: number;
  art?: string;
  cover?: string;
  popularity?: number;
  names?: Record<string, string>;
  [field: string]: unknown;
};

// The fields owned by IGDB. These are kept in sync; all others are custom.
// `first_release_date` is the game's earliest release anywhere, in seconds
// since 1970. It is absent when IGDB has no date, and in the future for games
// that are announced but not out.
//
// `artworks` and `cover` are the game's images. Each has an `image_id`, which
// is all that is needed to build an address on IGDB's image server.
type IgdbArtwork = {
  image_id?: string;
  artwork_type?: number;
  width?: number;
  height?: number;
};
type IgdbGame = {
  id: number;
  name: string;
  slug: string;
  first_release_date?: number;
  artworks?: IgdbArtwork[];
  cover?: { image_id?: string };
};

// Which artwork to use behind a game's page and social media card. This is a
// list of IGDB's artwork types, most preferred first. Only one is allowed:
// 2, key art without the game's logo. That is official publisher artwork.
//
// Two types are deliberately left out:
//   1, general "Artwork". Anyone can upload to it, and it contains fan art.
//      Only official artwork should represent a game here.
//   3, key art WITH the logo. These images are used as backgrounds, and a
//      logo behind the page's own text is a distraction.
//
// A game with no type 2 artwork uses its cover instead, which is official too.
const ARTWORK_TYPE_PREFERENCE = [2];

/**
 * Picks the image for a game's social media card. Returns `art`, the id of a
 * landscape artwork, or failing that `cover`, the id of its portrait cover.
 * A game with neither gets nothing, and its card is drawn without an image.
 */
const pickImage = ({
  artworks = [],
  cover,
}: IgdbGame): { art?: string; cover?: string } => {
  const landscape = artworks.filter(
    (artwork) =>
      artwork.image_id &&
      ARTWORK_TYPE_PREFERENCE.includes(artwork.artwork_type ?? 0) &&
      // Wide enough to fill a card without being stretched, and wider than tall.
      (artwork.width ?? 0) >= 1000 &&
      (artwork.width ?? 0) >= (artwork.height ?? 0) * 1.3,
  );
  // The card is about 1.9 times as wide as it is tall. Within the best type
  // available, take the artwork closest to that shape, so the least is cropped.
  const shapeError = (artwork: IgdbArtwork) =>
    Math.abs((artwork.width ?? 0) / (artwork.height ?? 1) - 1200 / 630);
  for (const type of ARTWORK_TYPE_PREFERENCE) {
    const [best] = landscape
      .filter((artwork) => artwork.artwork_type === type)
      .sort((a, b) => shapeError(a) - shapeError(b));
    if (best) return { art: best.image_id };
  }
  return cover?.image_id ? { cover: cover.image_id } : {};
};

const IGDB_PAGE_SIZE = 500; // the maximum IGDB allows per request
const IGDB_MAX_ATTEMPTS = 6;

// IGDB's published limits: "a rate limit of 4 requests per second" and "up to
// 8 open requests at any moment in time" (api-docs.igdb.com, Rate Limits).
// Requests are sent side by side to stay close to these, since a single page
// of games takes up to 1.5 seconds and one at a time would use a fraction of
// the allowance. The window is a little over a second, to leave a margin for
// clock differences between here and IGDB.
const IGDB_REQUESTS_PER_WINDOW = 4;
const IGDB_WINDOW_MS = 1100;
const IGDB_MAX_OPEN_REQUESTS = 8;

// How many pages each slice of a parallel pull should hold. Every slice ends
// with a part-filled page, so small slices waste requests, while a few large
// slices leave too little to run side by side. Records are not spread evenly
// across ids, so slices differ in size anyway.
const IGDB_PAGES_PER_SLICE = 8;

// Only games with a Twitch category are kept. IGDB lists each game's ids on
// other services as "external games", and source 14 is Twitch. This leaves out
// most DLC, bundles, special editions and mods, which have no category there.
// Unreleased games are included, as Twitch gives them a category in advance.
const IGDB_TWITCH_FILTER = "external_games.external_game_source = 14";

// IGDB has no single popularity figure. It publishes several scores per game
// ("popularity primitives"), each of one type and recalculated daily. This is
// the type used for the `popularity` field: 3 is "Playing", based on how many
// IGDB users currently mark the game as being played. Alternatives include
// 1 "Visits", 5 "24hr Peak Players" (Steam only) and 34 "24hr Hours Watched"
// (Twitch). The full list is at the `popularity_types` endpoint.
const IGDB_POPULARITY_TYPE = 3;

// Game names in other languages, from the better of IGDB's two sources.
//
// `game_localizations` records a name against a region id, so there is nothing
// to interpret. Only three regions exist at all, and only two hold names worth
// having: Japan has tens of thousands and Korea about ten thousand. ("Europe"
// is a continent rather than a language, and its entries are mostly empty.)
//
// This maps a language code on the site to the IGDB region whose names it
// uses, named by IGDB's own identifier for it. To add another, add a line
// here and the language itself in src/i18n/locales.ts.
const IGDB_NAME_REGIONS: Record<string, string> = { ja: "ja-JP", ko: "ko-KR" };

// Game names in other languages, from the weaker source: `alternative_names`.
//
// Chinese, Italian and Russian names are not held per region at all, so they
// can only come from here. The catch is that this table is free text. Each row
// carries a `comment` someone typed to say what the name is, and the same
// table also holds Windows executable names, acronyms, working titles,
// stylised spellings and romanisations, none of which is a game's name in
// another language. So only the comments listed below are read, and anything
// else is ignored.
//
// `search` narrows the pull to one language, as IGDB can filter on `comment`.
// `accept` is the comments to keep, best first: the first one a game has wins,
// so a game with both Chinese titles is listed under its simplified one.
//
// Treat what comes out of here as less trustworthy than the region names
// above. It is contributed by hand, and for languages written in the same
// script as English it holds some literal translations of titles that shipped
// in English anyway, such as "Regenbogen 6 Belagerung" for Rainbow Six Siege.
// That is why French, German and Spanish are left out: those pages show the
// English name, which for most games is the name the game was sold under.
const IGDB_NAME_COMMENTS: Record<
  string,
  { search: string; accept: readonly string[] }
> = {
  // Simplified first: it is both the commoner script and the larger set here.
  zh: {
    search: "chinese",
    accept: [
      "chinese title - simplified",
      "chinese title",
      "chinese title - traditional",
    ],
  },
  it: { search: "italian", accept: ["italian title"] },
  ru: { search: "russian", accept: ["russian title"] },
  // Japanese and Korean are already covered by IGDB_NAME_REGIONS, which is the
  // better source. These only fill in games that have no name there.
  ja: {
    search: "japanese",
    accept: ["japanese title - original", "japanese title"],
  },
  ko: { search: "korean", accept: ["korean title"] },
};

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// The rate limiter shared by every request. Requests wait their turn in the
// order they asked, and each turn waits until both limits allow a new request.
const recentStarts: number[] = []; // start times within the window, oldest first
let openRequests = 0;
let lastTurn: Promise<void> = Promise.resolve();
let wakeOnRelease: (() => void) | undefined;

/** Waits until a request may start under IGDB's limits, and counts it as open. */
const acquireRequestSlot = (): Promise<void> => {
  const turn = lastTurn.then(async () => {
    while (true) {
      const now = Date.now();
      while (recentStarts.length > 0 && recentStarts[0] <= now - IGDB_WINDOW_MS)
        recentStarts.shift();
      if (openRequests >= IGDB_MAX_OPEN_REQUESTS) {
        await new Promise<void>((resolve) => (wakeOnRelease = resolve));
      } else if (recentStarts.length >= IGDB_REQUESTS_PER_WINDOW) {
        await sleep(recentStarts[0] + IGDB_WINDOW_MS - now);
      } else {
        recentStarts.push(now);
        openRequests++;
        return;
      }
    }
  });
  lastTurn = turn;
  return turn;
};

const releaseRequestSlot = () => {
  openRequests--;
  wakeOnRelease?.();
  wakeOnRelease = undefined;
};

/** POSTs a query to IGDB, retrying rate limits, server errors and network failures. */
const igdbQuery = async <T>(
  endpoint: string,
  token: string,
  body: string,
): Promise<T> => {
  let lastError: unknown;
  for (let attempt = 1; attempt <= IGDB_MAX_ATTEMPTS; attempt++) {
    if (attempt > 1) await sleep(Math.min(500 * 2 ** (attempt - 2), 15_000));
    await acquireRequestSlot();
    try {
      const response = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
        method: "POST",
        headers: {
          "Client-ID": CLIENT_KEY,
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        body,
        signal: AbortSignal.timeout(30_000),
      });
      if (response.ok) return (await response.json()) as T;
      lastError = new Error(
        `IGDB ${endpoint} responded ${response.status}: ${await response.text()}`,
      );
      // Only rate limits and server errors are worth retrying.
      if (response.status !== 429 && response.status < 500) break;
    } catch (err) {
      lastError = err; // network failure or timeout
    } finally {
      releaseRequestSlot();
    }
  }
  throw lastError;
};

/**
 * Pulls every record of `endpoint` that matches `filter`, sorted by id, and
 * IGDB's count of how many there should be.
 *
 * The id range is split into slices of about IGDB_PAGES_PER_SLICE pages,
 * which are fetched side by side within the rate limits. Within a slice, records are paged by
 * id ("where id > last seen") instead of by offset, so records added or
 * removed mid-run cannot cause skipped or duplicated records. The last slice
 * has no upper bound, so records added past the end during the run are found.
 */
const fetchAllById = async <T extends { id: number }>(
  endpoint: string,
  token: string,
  fields: string,
  filter: string,
  label: string,
): Promise<{ records: T[]; count: number }> => {
  const [{ count }, [newest]] = await Promise.all([
    igdbQuery<{ count: number }>(
      `${endpoint}/count`,
      token,
      `where ${filter};`,
    ),
    igdbQuery<{ id: number }[]>(
      endpoint,
      token,
      `fields id; where ${filter}; sort id desc; limit 1;`,
    ),
  ]);
  if (!newest) return { records: [], count };

  const slices = Math.max(
    1,
    Math.ceil(count / (IGDB_PAGE_SIZE * IGDB_PAGES_PER_SLICE)),
  );
  const sliceSize = Math.ceil(newest.id / slices);
  const records: T[] = [];
  const fetchSlice = async (after: number, upTo?: number) => {
    const bound = upTo === undefined ? "" : ` & id <= ${upTo}`;
    let lastId = after;
    while (true) {
      const page = await igdbQuery<T[]>(
        endpoint,
        token,
        `fields ${fields}; where ${filter} & id > ${lastId}${bound}; sort id asc; limit ${IGDB_PAGE_SIZE};`,
      );
      for (const record of page) records.push(record);
      if (page.length > 0)
        console.log(`Fetched ${records.length} of ~${count} ${label}`);
      if (page.length < IGDB_PAGE_SIZE) return;
      lastId = page[page.length - 1].id;
    }
  };
  await Promise.all(
    Array.from({ length: slices }, (_, slice) =>
      fetchSlice(
        slice * sliceSize,
        slice === slices - 1 ? undefined : (slice + 1) * sliceSize,
      ),
    ),
  );
  // Slices finish in any order. Sorting restores the order a single pass
  // would give, which decides which name wins where a game has several.
  records.sort((a, b) => a.id - b.id);
  return { records, count };
};

/** Reads the saved games list, or returns an empty list if there is none yet. */
const readSavedGames = (file: string): Game[] => {
  if (!fs.existsSync(file)) return [];
  const saved: unknown = JSON.parse(fs.readFileSync(file, "utf-8"));
  if (!Array.isArray(saved)) {
    throw new Error(`${file} does not contain an array of games.`);
  }
  return saved;
};

/**
 * Pulls the current popularity score of every game that has one. Most games
 * have none. Scores are small fractions that only mean something relative to
 * each other: higher is more popular.
 */
const fetchPopularity = async (token: string): Promise<Map<number, number>> => {
  type Primitive = { id: number; game_id: number; value: number };
  const { records } = await fetchAllById<Primitive>(
    "popularity_primitives",
    token,
    "game_id,value",
    `popularity_type = ${IGDB_POPULARITY_TYPE}`,
    "popularity scores",
  );
  const popularityById = new Map<number, number>();
  for (const { game_id, value } of records) {
    if (typeof value !== "number" || value <= 0) continue;
    popularityById.set(
      game_id,
      Math.max(value, popularityById.get(game_id) ?? 0),
    );
  }
  return popularityById;
};

/**
 * Pulls every game's name in each language listed in IGDB_NAME_REGIONS.
 * Returns, for each game id, the names it has: `{ ja: "..." }`. Most games
 * have none and are not in the result.
 */
const fetchLocalNames = async (
  token: string,
): Promise<Map<number, Record<string, string>>> => {
  type Localization = { id: number; game?: number; name?: string };
  const pulls = await Promise.all(
    Object.entries(IGDB_NAME_REGIONS).map(async ([language, identifier]) => {
      const [region] = await igdbQuery<{ id: number }[]>(
        "regions",
        token,
        `fields identifier; where identifier = "${identifier}"; limit 1;`,
      );
      if (!region)
        throw new Error(
          `IGDB has no region "${identifier}", needed for "${language}" names.`,
        );
      const { records } = await fetchAllById<Localization>(
        "game_localizations",
        token,
        "game,name",
        `region = ${region.id}`,
        `"${language}" names`,
      );
      return { language, records };
    }),
  );
  const namesById = new Map<number, Record<string, string>>();
  for (const { language, records } of pulls) {
    for (const { game, name } of records) {
      // Some entries exist only to hold a regional cover, and have no name.
      if (typeof game !== "number" || !name?.trim()) continue;
      namesById.set(game, {
        ...namesById.get(game),
        [language]: name.trim(),
      });
    }
  }
  return namesById;
};

/**
 * Pulls every game's name in each language listed in IGDB_NAME_COMMENTS from
 * IGDB's `alternative_names`. Returns, for each game id, the names it has.
 *
 * Only the comments that language accepts are kept, and where a game has
 * several for one language the earliest in its `accept` list wins.
 */
const fetchAlternativeNames = async (
  token: string,
): Promise<Map<number, Record<string, string>>> => {
  type AlternativeName = {
    id: number;
    game?: number;
    name?: string;
    comment?: string;
  };
  const pulls = await Promise.all(
    Object.entries(IGDB_NAME_COMMENTS).map(
      async ([language, { search, accept }]) => {
        const { records } = await fetchAllById<AlternativeName>(
          "alternative_names",
          token,
          "game,name,comment",
          `comment ~ *"${search}"*`,
          `"${language}" alternative names`,
        );
        return { language, accept, records };
      },
    ),
  );
  const namesById = new Map<number, Record<string, string>>();
  for (const { language, accept, records } of pulls) {
    // How good a match each accepted comment is. A lower rank wins.
    const rankOf = new Map(accept.map((comment, rank) => [comment, rank]));
    const ranks = new Map<number, number>();
    for (const { game, name, comment } of records) {
      if (typeof game !== "number" || !name?.trim()) continue;
      // Capitalisation of the comment varies, so it is compared in lower case.
      const rank = rankOf.get(comment?.trim().toLowerCase() ?? "");
      if (rank === undefined) continue;
      const held = ranks.get(game);
      if (held !== undefined && held <= rank) continue;
      namesById.set(game, {
        ...namesById.get(game),
        [language]: name.trim(),
      });
      ranks.set(game, rank);
    }
    console.log(`Kept ${ranks.size} "${language}" alternative names`);
  }
  return namesById;
};

/**
 * Adds the names in `extra` to `names`, keeping any name `names` already has.
 * This lets a weaker source fill the gaps a better one leaves without ever
 * overwriting it.
 */
const fillNameGaps = (
  names: Map<number, Record<string, string>>,
  extra: Map<number, Record<string, string>>,
): void => {
  for (const [game, found] of extra) {
    // Later keys win, so the names already held are spread last.
    names.set(game, { ...found, ...names.get(game) });
  }
};

/**
 * Pulls the id, name and slug of every IGDB game that has a Twitch category,
 * released or not, plus its current popularity score where it has one, and brings `outFile`
 * in line with them.
 *
 * Games are matched by id. A new id is appended as `{ id, name, slug }`, and
 * a changed (or missing) name or slug is updated in place. `art` or `cover`
 * (the image for the game's social media card), `released` (the
 * first release date, in seconds since 1970), `popularity` and `names` (the
 * game's name in other languages) are replaced with their values at the time
 * of the run, and removed from games that no longer have one. Saved games that IGDB no longer returns, or that have no
 * Twitch category, are removed. Custom fields and record order are kept.
 */
export const fetchAllGames = async (
  outFile = "./src/data/games.json",
): Promise<Game[]> => {
  readSavedGames(outFile); // fail now, not after the pull, if the file is unreadable
  const token = await getAuthToken();
  if (!token) {
    throw new Error(
      "Twitch auth returned no access token. Check the .env keys.",
    );
  }

  // All four pulls share the rate limiter, so running them together keeps it
  // busy without going over IGDB's limits.
  const [
    { records: fetched, count },
    popularityById,
    namesById,
    alternativeNames,
  ] = await Promise.all([
    fetchAllById<IgdbGame>(
      "games",
      token,
      "name,slug,first_release_date,cover.image_id,artworks.image_id,artworks.artwork_type,artworks.width,artworks.height",
      IGDB_TWITCH_FILTER,
      "games",
    ),
    fetchPopularity(token),
    fetchLocalNames(token),
    fetchAlternativeNames(token),
  ]);

  // Removing games relies on the pull being complete, so refuse to prune the
  // file against a pull that came back far short of what IGDB reported.
  if (fetched.length < count * 0.9) {
    throw new Error(
      `Only fetched ${fetched.length} of ~${count} games. Nothing was saved.`,
    );
  }
  // Second, so the names held per region are kept where both sources have one.
  fillNameGaps(namesById, alternativeNames);

  // Re-read the file here so edits made to it during the pull are kept.
  const savedGames = readSavedGames(outFile);
  const fetchedIds = new Set(fetched.map((game) => game.id));
  const games = savedGames.filter((game) => fetchedIds.has(game.id));
  const removed = savedGames.length - games.length;
  const indexById = new Map(games.map((game, index) => [game.id, index]));
  let added = 0;
  let updated = 0;
  for (const { id, name, slug } of fetched) {
    const index = indexById.get(id);
    if (index === undefined) {
      games.push({ id, name, slug });
      added++;
      continue;
    }
    const saved = games[index];
    if (saved.name === name && saved.slug === slug) continue;
    // Rebuild the record so a newly added slug sits beside the name, ahead
    // of any custom fields. Later keys overwrite in place, keeping the order.
    // @ts-expect-error Weirdness
    games[index] = { id, name, slug, ...saved, name, slug };
    updated++;
  }

  // Release date, image and popularity are brought in line with this run on
  // every record, and dropped from games that no longer have them.
  const releasedById = new Map<number, number>();
  const imageById = new Map<number, { art?: string; cover?: string }>();
  for (const game of fetched) {
    if (typeof game.first_release_date === "number") {
      releasedById.set(game.id, game.first_release_date);
    }
    imageById.set(game.id, pickImage(game));
  }
  let redated = 0;
  let reimaged = 0;
  let rescored = 0;
  let renamed = 0;
  for (let index = 0; index < games.length; index++) {
    const {
      id,
      name,
      slug,
      released: savedReleased,
      art: savedArt,
      cover: savedCover,
      popularity: savedPopularity,
      names: savedNames,
      ...custom
    } = games[index];
    const released = releasedById.get(id);
    const { art, cover } = imageById.get(id) ?? {};
    const popularity = popularityById.get(id);
    // A name the same as the English one adds nothing, so it is left out.
    const localNames = Object.entries(namesById.get(id) ?? {}).filter(
      ([, localName]) => localName !== name,
    );
    const names =
      localNames.length > 0 ? Object.fromEntries(localNames) : undefined;
    const sameImage = savedArt === art && savedCover === cover;
    const sameNames = JSON.stringify(savedNames) === JSON.stringify(names);
    if (
      savedReleased === released &&
      sameImage &&
      savedPopularity === popularity &&
      sameNames
    )
      continue;
    // Rebuild the record so these sit after the slug, ahead of any custom
    // fields.
    games[index] = {
      id,
      name,
      ...(slug !== undefined && { slug }),
      ...(released !== undefined && { released }),
      ...(art !== undefined && { art }),
      ...(cover !== undefined && { cover }),
      ...(popularity !== undefined && { popularity }),
      ...(names !== undefined && { names }),
      ...custom,
    };
    if (savedReleased !== released) redated++;
    if (!sameImage) reimaged++;
    if (savedPopularity !== popularity) rescored++;
    if (!sameNames) renamed++;
  }
  console.log(
    `${added} games added, ${updated} updated, ${removed} removed, ${redated} release dates changed, ${reimaged} images changed, ${rescored} popularity scores changed, ${renamed} translated names changed`,
  );
  if (added + updated + removed + redated + reimaged + rescored + renamed === 0)
    return games;

  // Compact JSON with one game per line. The file is not meant to be read or
  // edited by hand, but a line per game keeps the diff between runs small.
  const lines = games.map((game) => JSON.stringify(game));
  const output = "[\n" + lines.join(",\n") + "\n]\n";

  // Write to a temp file first so a crash never leaves a half-written file.
  const tempFile = `${outFile}.tmp`;
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(tempFile, output, "utf-8");
  fs.renameSync(tempFile, outFile);
  return games;
};

// Optional first argument overrides the output path.
await fetchAllGames(process.argv[2]);
