const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export const youTubeWatchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

/** The video id of a YouTube URL, or null for anything else. */
export const parseYouTubeId = (value) => {
  if (typeof value !== "string") return null;

  let url;
  try {
    url = new URL(value.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;

  const [first, second] = url.pathname.split("/").filter(Boolean);
  let id = null;
  if (url.hostname === "youtu.be") id = first;
  else if (YOUTUBE_HOSTS.has(url.hostname)) {
    if (first === "watch") id = url.searchParams.get("v");
    else if (first === "embed" || first === "shorts") id = second;
  }

  return id && VIDEO_ID.test(id) ? id : null;
};

/** Official YouTube trailer first, from TMDB's /movie/{id}/videos results. */
export const pickTmdbTrailer = (videos = [], language = "en") => {
  const score = (video) => (video.official ? 2 : 0) + (video.iso_639_1 === language ? 1 : 0);
  const best = videos
    .filter((video) => video.site === "YouTube" && video.type === "Trailer" && VIDEO_ID.test(video.key))
    .sort((a, b) => score(b) - score(a))[0];
  return best ? youTubeWatchUrl(best.key) : null;
};
