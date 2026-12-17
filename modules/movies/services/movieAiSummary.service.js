import Movie from "../models/Movie.js";
import { ai, MODEL_GENERATION, FALLBACK_GENERATION_MODELS } from "../../user-ai/config/gemini.config.js";

/**
 * Movie "Ask AI" summaries.
 *
 * Why this is fast:
 *  - the summary streams to the browser as Gemini writes it (no waiting for the whole text)
 *  - the movie's own record is read from our database at once; TMDB runs alongside and is
 *    only waited for briefly
 *  - one generation is shared: opening the modal twice, or hovering the button first,
 *    never starts a second Gemini call
 *  - finished summaries are kept for a few hours
 */

const SUMMARY_TTL_MS = 6 * 60 * 60 * 1000;
const TMDB_TTL_MS = 24 * 60 * 60 * 1000;
const TMDB_WAIT_FOR_PROMPT_MS = 700;
const TMDB_TIMEOUT_MS = 3500;
const MAX_ENTRIES = 300;

const finished = new Map(); // key -> { summary, meta, expires }
const running = new Map(); // key -> job
const tmdbCache = new Map(); // key -> { value, expires }

const remember = (map, key, value) => {
  if (map.size >= MAX_ENTRIES) map.delete(map.keys().next().value);
  map.set(key, value);
};

export const summaryKey = (movieTitle, releaseDate) => {
  const year = releaseDate ? new Date(releaseDate).getFullYear() : "";
  return `${String(movieTitle).trim().toLowerCase()}|${Number.isFinite(year) ? year : ""}`;
};

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const tmdbHeaders = (token) => ({ Authorization: `Bearer ${token}`, accept: "application/json" });

/** TMDB: one search, then one detail call that already includes the credits. */
const fetchTmdbMeta = async ({ movieTitle, releaseDate }) => {
  const token = process.env.TMDB_BEARER_TOKEN || process.env.NEXT_PUBLIC_TMDB_BEARER_TOKEN;
  if (!token) return null;

  const key = summaryKey(movieTitle, releaseDate);
  const cached = tmdbCache.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;

  try {
    const signal = AbortSignal.timeout(TMDB_TIMEOUT_MS);
    const searchUrl = new URL("https://api.themoviedb.org/3/search/movie");
    searchUrl.searchParams.set("query", String(movieTitle).trim());
    searchUrl.searchParams.set("language", "en-US");
    searchUrl.searchParams.set("page", "1");

    const searchRes = await fetch(searchUrl, { headers: tmdbHeaders(token), signal });
    if (!searchRes.ok) return null;
    const results = (await searchRes.json()).results || [];

    const requestedYear = releaseDate ? new Date(releaseDate).getFullYear() : null;
    const match =
      results.find((movie) => {
        if (!Number.isFinite(requestedYear)) return true;
        const year = movie.release_date ? new Date(movie.release_date).getFullYear() : null;
        return year === requestedYear;
      }) || null;
    if (!match?.id) return null;

    const detailRes = await fetch(
      `https://api.themoviedb.org/3/movie/${match.id}?language=en-US&append_to_response=credits`,
      { headers: tmdbHeaders(token), signal }
    );
    if (!detailRes.ok) return null;
    const detail = await detailRes.json();
    const credits = detail.credits || {};

    const value = {
      cast: (credits.cast || []).slice(0, 6).map((p) => p?.name).filter(Boolean),
      director: (credits.crew || []).filter((m) => m?.job === "Director").map((m) => m?.name).filter(Boolean)[0] || null,
      writers: (credits.crew || [])
        .filter((m) => ["Writer", "Screenplay", "Story"].includes(m?.job))
        .map((m) => m?.name)
        .filter(Boolean)
        .slice(0, 3),
      genres: (detail.genres || []).map((g) => g?.name).filter(Boolean).slice(0, 5),
      runtime: detail.runtime || null,
      releaseDate: detail.release_date || releaseDate || null,
    };
    remember(tmdbCache, key, { value, expires: Date.now() + TMDB_TTL_MS });
    return value;
  } catch (error) {
    console.warn("[Movie AI] TMDB lookup skipped:", error.message);
    return null;
  }
};

/** What our own database knows about the movie (instant, and the source of truth for this app). */
const fetchLocalMeta = async (movieTitle) => {
  try {
    const movie = await Movie.findOne({ name: new RegExp(`^${escapeRegex(movieTitle.trim())}$`, "i") })
      .select("description genre language runtimeMinutes releaseDate rating")
      .lean();
    if (!movie) return null;
    return {
      description: movie.description || "",
      genres: Array.isArray(movie.genre) ? movie.genre.slice(0, 5) : [],
      language: movie.language || "",
      runtime: movie.runtimeMinutes || null,
      releaseDate: movie.releaseDate ? new Date(movie.releaseDate).toISOString().slice(0, 10) : null,
    };
  } catch {
    return null;
  }
};

const mergeMeta = (local, tmdb) => {
  const merged = {
    cast: tmdb?.cast || [],
    director: tmdb?.director || null,
    writers: tmdb?.writers || [],
    genres: (tmdb?.genres?.length ? tmdb.genres : local?.genres) || [],
    runtime: tmdb?.runtime || local?.runtime || null,
    releaseDate: tmdb?.releaseDate || local?.releaseDate || null,
  };
  const hasAny = merged.cast.length || merged.director || merged.genres.length || merged.runtime || merged.releaseDate;
  return hasAny ? merged : null;
};

const buildPrompt = ({ movieTitle, releaseDate, local, meta }) => {
  const lines = [
    "You are a movie expert writing a short, engaging overview for a ticket-booking app.",
    "Write clean markdown with these bold headings, each followed by 1-2 hyphen bullets (never asterisk bullets):",
    "**Story:**",
    "**Tone & Audience:**",
    "**Why it stands out:**",
    "**What to expect:**",
    "**Quick note:**",
    "Keep the whole answer between 150 and 220 words. Be specific, natural and easy to read.",
    "Use only the facts below plus well-known public facts; if unsure about something, leave it out rather than guess. Do not invent cast, ratings or plot points.",
    `Movie title: ${movieTitle}`,
  ];
  const release = releaseDate || meta?.releaseDate || local?.releaseDate;
  if (release) lines.push(`Release date: ${release}`);
  if (meta?.director) lines.push(`Director: ${meta.director}`);
  if (meta?.cast?.length) lines.push(`Cast: ${meta.cast.join(", ")}`);
  if (meta?.genres?.length) lines.push(`Genres: ${meta.genres.join(", ")}`);
  if (local?.language) lines.push(`Language: ${local.language}`);
  if (meta?.runtime) lines.push(`Runtime: ${meta.runtime} minutes`);
  if (local?.description) lines.push(`Official synopsis: ${local.description.slice(0, 600)}`);
  return lines.join("\n");
};

const toFriendlyError = (error) => {
  const message = String(error?.message || "");
  const busy = /429|quota|rate limit|too many requests|resource.?exhausted|overloaded|unavailable|503/i.test(message);
  return busy
    ? "Server busy, please wait a moment before trying again"
    : "Unable to load AI movie details. Please try again.";
};

class Job {
  constructor() {
    this.meta = null;
    this.chunks = [];
    this.done = false;
    this.error = null;
    this.listeners = new Set();
  }

  emit(event) {
    for (const listener of this.listeners) listener(event);
  }

  /** Replays what already happened, then follows live. Returns an unsubscribe function. */
  subscribe(listener) {
    if (this.meta) listener({ type: "meta", meta: this.meta });
    if (this.chunks.length) listener({ type: "chunk", text: this.chunks.join("") });
    if (this.error) {
      listener({ type: "error", message: this.error });
      return () => {};
    }
    if (this.done) {
      listener({ type: "done" });
      return () => {};
    }
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
}

const run = async (job, { movieTitle, releaseDate, key }) => {
  try {
    // Both start together; the local record is quick, TMDB may take a second or two.
    const localPromise = fetchLocalMeta(movieTitle);
    const tmdbPromise = fetchTmdbMeta({ movieTitle, releaseDate });

    const local = await localPromise;
    if (local) {
      job.meta = mergeMeta(local, null);
      if (job.meta) job.emit({ type: "meta", meta: job.meta });
    }

    // The prompt waits briefly for TMDB; its details still reach the chips when they arrive.
    let tmdb = await Promise.race([tmdbPromise, new Promise((resolve) => setTimeout(() => resolve(undefined), TMDB_WAIT_FOR_PROMPT_MS))]);
    const tmdbLate = tmdb === undefined;
    if (tmdbLate) tmdb = null;

    const publishMeta = (tmdbMeta) => {
      const merged = mergeMeta(local, tmdbMeta);
      if (merged) {
        job.meta = merged;
        job.emit({ type: "meta", meta: merged });
      }
    };
    if (tmdb) publishMeta(tmdb);
    else if (tmdbLate) tmdbPromise.then((late) => late && publishMeta(late));

    const prompt = buildPrompt({ movieTitle, releaseDate, local, meta: mergeMeta(local, tmdb) });

    let lastError = null;
    let streamed = false;
    for (const model of [MODEL_GENERATION, ...FALLBACK_GENERATION_MODELS]) {
      try {
        const stream = await ai.models.generateContentStream({
          model,
          contents: [{ role: "user", parts: [{ text: prompt }] }],
          config: { temperature: 0.35, maxOutputTokens: 900 },
        });
        for await (const part of stream) {
          if (part.text) {
            streamed = true;
            job.chunks.push(part.text);
            job.emit({ type: "chunk", text: part.text });
          }
        }
        lastError = null;
        break;
      } catch (error) {
        lastError = error;
        console.warn(`[Movie AI] ${model} failed:`, error.message);
        if (streamed) break; // already showing text, do not restart it
      }
    }

    if (lastError || !job.chunks.length) throw lastError || new Error("No summary returned");

    job.done = true;
    job.emit({ type: "done" });
    remember(finished, key, { summary: job.chunks.join(""), meta: job.meta, expires: Date.now() + SUMMARY_TTL_MS });
  } catch (error) {
    console.error("[Movie AI] generation failed:", error.message);
    job.error = toFriendlyError(error);
    job.emit({ type: "error", message: job.error });
  } finally {
    running.delete(key);
  }
};

/** A finished summary, a generation already in progress, or a new one. */
export const getSummaryJob = ({ movieTitle, releaseDate }) => {
  const key = summaryKey(movieTitle, releaseDate);

  const cached = finished.get(key);
  if (cached && cached.expires > Date.now()) {
    const job = new Job();
    job.meta = cached.meta;
    job.chunks = [cached.summary];
    job.done = true;
    return job;
  }

  let job = running.get(key);
  if (!job) {
    job = new Job();
    running.set(key, job);
    void run(job, { movieTitle, releaseDate, key });
  }
  return job;
};
