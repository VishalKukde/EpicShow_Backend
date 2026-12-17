import { ai, MODEL_GENERATION, FALLBACK_GENERATION_MODELS } from "../config/gemini.config.js";
import { retrieveKnowledge } from "./rag.service.js";
import {
  getUserBookings,
  getUserRefundStatus,
  getUserCoupons,
  getUserProfileAndWallet,
  searchMoviesInDb,
  searchSportsInDb,
  searchGamingInDb,
  searchTrainsInDb,
  searchEventsInDb,
  getUserPayments,
} from "./mongoTools.service.js";
import { buildUserAiSystemPrompt } from "../prompts/userAi.prompt.js";

/**
 * Extract candidate movie title or keyword from user query
 * @param {string} text
 * @returns {string|null}
 */
function extractMovieSearchTerm(text = "") {
  let cleaned = text.trim();
  cleaned = cleaned.replace(/[?!.,;:'"’]/g, " ");

  // Remove common question prefixes & fillers
  cleaned = cleaned.replace(
    /\b(is|are|do you have|can you show|can you tell me about|tell me about|details of|search for|information on|what about|any info on|show me|find|about)\b/gi,
    " "
  );

  // Remove platform & media context stopwords & words like "available", "there", "in db", etc.
  cleaned = cleaned.replace(
    /\b(available in epicshow|available in db|in the database|in db|on epicshow|in catalog|catalog|tickets?|showtimes?|playing|movies?|films?|cinema|available|there|present|now|today|tonight)\b/gi,
    " "
  );

  // Attribute / question words: "what is the runtime of Leo" -> "Leo"
  cleaned = cleaned.replace(
    /\b(and|or|what|which|when|where|who|whose|how|long|much|many|the|a|an|of|for|in|on|at|to|does|did|will|would|has|have|its|it|this|that|runtime|duration|length|rating|rated|ratings|genre|genres|language|languages|release|released|date|price|prices|cost|cast|actors?|director|story|plot|synopsis|review|reviews|trailer|timing|timings|time|seat|seats|me|please|i|want|know|give|tell)\b/gi,
    " "
  );

  cleaned = cleaned.trim().replace(/\s+/g, " ");
  // Don't treat generic keywords as a particular movie title
  const stopwords = new Set([
    "the", "a", "an", "upcoming", "latest", "best", "top", "all", "new", "released", "recommend",
    "recommendation", "suggestions?", "good", "hit", "popular", "available", "any", "which", "what"
  ]);

  if (cleaned.length >= 2 && !stopwords.has(cleaned.toLowerCase())) {
    return cleaned;
  }
  return null;
}

/**
 * Extract train route (from and to stations)
 * @param {string} text
 * @returns {{ from: string, to: string }|null}
 */
function extractTrainRoute(text = "") {
  const match = text.match(/\bfrom\s+([a-zA-Z\s]+?)\s+to\s+([a-zA-Z\s]+?)(?:\s+(?:train|trains|express|\?|$)|$)/i);
  if (match && match[1].trim() && match[2].trim()) {
    return {
      from: match[1].trim(),
      to: match[2].trim(),
    };
  }
  return null;
}

/**
 * Extract sports team, league, or sport keyword
 * @param {string} text
 * @returns {string|null}
 */
function extractSportsKeyword(text = "", sportMentioned = false) {
  const lower = text.toLowerCase();
  // Team / league names are specific enough on their own
  const teamKeywords = [
    "csk", "mumbai indians", "rcb", "rajasthan royals", "kolkata knight riders", "sunrisers",
    "delhi capitals", "punjab kings", "gujarat titans", "lucknow super giants", "ipl", "cricket", "football",
    "wankhede", "chepauk",
  ];
  for (const kw of teamKeywords) {
    if (new RegExp(`\\b${kw}\\b`).test(lower)) return kw;
  }
  // Bare city names ("mumbai") only mean sports when a sport was actually mentioned
  if (sportMentioned) {
    const cities = ["chennai", "mumbai", "bengaluru", "bangalore", "kolkata", "hyderabad", "delhi", "punjab", "gujarat", "rajasthan", "lucknow"];
    for (const city of cities) {
      if (lower.includes(city)) return city;
    }
  }
  return null;
}

const EVENT_CITIES = ["mumbai", "delhi", "bengaluru", "bangalore", "pune", "hyderabad", "chennai", "kolkata", "ahmedabad", "jaipur", "goa", "gurgaon", "noida"];
const EVENT_CATEGORY_WORDS = {
  concert: "concert", concerts: "concert", gig: "concert", festival: "festival", festivals: "festival",
  comedy: "comedy", standup: "comedy", "stand-up": "comedy", workshop: "workshop", workshops: "workshop",
  conference: "conference", conferences: "conference", meetup: "conference",
};

/** Event keyword: a city or title words, with filler (dates, "any events", ...) removed. */
function extractEventQuery(text = "") {
  const lower = text.toLowerCase();
  const city = EVENT_CITIES.find((c) => lower.includes(c));
  if (city) return { query: city === "bangalore" ? "bengaluru" : city };
  const cleaned = lower
    .replace(/[?!.,;:'"’]/g, " ")
    .replace(
      /\b(any|are|there|is|do|you|have|show|me|find|list|upcoming|latest|new|all|events?|concerts?|festivals?|comedy|stand-?up|workshops?|conferences?|meetups?|gigs?|live|shows?|tickets?|price|prices|cost|how|much|what|which|when|where|about|tell|details|of|for|the|a|an|in|on|at|near|this|next|coming|weekend|week|month|today|tonight|tomorrow|available|book|booking|to|can|i|want|going|happening|around|here|please|cheap|cheapest|best|good|my)\b/g,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
  return { query: cleaned.length >= 3 ? cleaned : null };
}

function extractEventCategory(text = "") {
  for (const word of text.toLowerCase().split(/[^a-z-]+/)) {
    if (EVENT_CATEGORY_WORDS[word]) return EVENT_CATEGORY_WORDS[word];
  }
  return null;
}

/** For follow-ups like "what is its runtime?" reuse the movie named earlier in the chat. */
function lastMovieFromHistory(history = []) {
  const userTurns = (Array.isArray(history) ? history : []).filter((h) => h?.role === "user" && typeof h.text === "string");
  for (let i = userTurns.length - 1; i >= Math.max(0, userTurns.length - 3); i--) {
    const candidate = extractMovieSearchTerm(userTurns[i].text);
    if (candidate && candidate.split(/\s+/).length <= 5) return candidate;
  }
  return null;
}

/**
 * Extract gaming keyword
 * @param {string} text
 * @returns {string|null}
 */
function extractGamingKeyword(text = "") {
  const lower = text.toLowerCase();
  const known = ["bgmi", "fifa", "f1", "vr", "console", "arcade", "lan", "tournament", "expo", "carnival"];
  for (const kw of known) {
    if (lower.includes(kw)) {
      return kw;
    }
  }
  return null;
}

/**
 * Detect what dynamic database tools to query based on user message and history
 * @param {string} text
 * @param {Array<{ role: string, text: string }>} history
 * @returns {object}
 */
function analyzeIntent(text = "", history = []) {
  const lower = text.toLowerCase().trim();

  // Category mentions
  const mentionsMovie = /\b(movie|movies|cinema|film|films|theater|theatre|movei|movi|moview|filim)\b/i.test(lower);
  const mentionsTrain = /\b(train|trains|railway|irctc|pnr|berth|coach|station|shatabdi|rajdhani|express)\b/i.test(lower);
  const mentionsSports = /\b(sport|sports|cricket|football|match|matches|stadium|ipl|league|csk|rcb|mi)\b/i.test(lower);
  const mentionsGaming = /\b(gaming|game|games|vr|console|arcade|lan|bgmi|fifa|tournament|esports)\b/i.test(lower);
  const mentionsEvent = /\b(event|events|concert|concerts|festival|festivals|comedy|stand-?up|workshop|workshops|conference|conferences|meetup|gig|gigs)\b/i.test(lower);
  const isPolicyOrHelp =
    /\b(how|why|policy|policies|cancel|cancellation|terms|rules?|allowed|fees?|charges?|login|log in|sign ?up|password|otp|membership|plans?|pro|support|contact|help|payment|upi|card|developer|developed|who (made|built))\b/i.test(lower);

  let selectedCategory = null;
  if (mentionsMovie) selectedCategory = "movie";
  else if (mentionsEvent) selectedCategory = "event";
  else if (mentionsTrain) selectedCategory = "train";
  else if (mentionsSports) selectedCategory = "sports";
  else if (mentionsGaming) selectedCategory = "gaming";

  // Booking query detection
  const isBookingQuery =
    // "last movie booking details", "my recent tickets", "booking status", "did I book ..."
    /\b(my|last|latest|recent|previous|past|booked)\b(\s+[\w-]+){0,3}\s+(bookings?|tickets?|reservations?|orders?)\b/i.test(lower) ||
    /\b(bookings?|tickets?|reservations?)\s+(details?|status|history|info|information)\b/i.test(lower) ||
    /\b(did|have|had) i (book|booked|bought)\b/i.test(lower) ||
    /\b(my booking|my ticket|last booking|latest booking|previous booking|show my ticket|booked ticket|booking details|my reservation|check my booking|what did i book|recent booking)\b/i.test(
      lower
    );

  // If user asks for last booking, immediately retrieve bookings from DB (no disambiguation barrier)
  const needsBookings = isBookingQuery;

  const needsRefunds = /\b(refunds?|refunded|money back|cancel(l)?ed (booking|ticket|order))\b/i.test(lower);
  const needsPayments =
    /\b(payments?|paid|transactions?|charged|deducted|debited|receipt|invoice|razorpay|upi|payment failed|failed payment|subscription)\b/i.test(lower) &&
    /\b(my|i|me|was|were|did|status|last|recent|failed|deducted|charged)\b/i.test(lower);
  const needsCoupons = /\b(coupons?|offers?|promo( code)?|discounts?|vouchers?)\b/i.test(lower) && /\b(my|i|me|have|available|active)\b/i.test(lower);

  const isBookingAttempt =
    /\b(book|booking|reserve|reservation|buy|purchase|lock)\b.*\b(ticket|tickets|seat|seats|show|shows|pass|passes|berth|berths)\b/i.test(
      lower
    ) ||
    /\b(book now|book for me|can you book|book this|book a ticket|book tickets|i want to book|i wanna book|help me book|please book)\b/i.test(
      lower
    );

  const isGreeting =
    /^(hi|hello|hey|greetings|good\s+(morning|afternoon|evening)|howdy|sup)\b/i.test(lower) &&
    lower.split(/\s+/).length <= 4;

  const needsWallet =
    /\b(wallet|balance|my money|funds|cash balance|reward points?|rewards?|how much money|check balance)\b/i.test(
      lower
    );
  const isPersonal = /\b(my|mine|me|i|i'm|im|i've|ive|did i|have i)\b/i.test(lower);

  const needsProfile =
    /\b(my profile|my account|my details|user details|account details|who am i|phone number|membership status)\b/i.test(
      lower
    );

  // Movie sub-intents
  const isUpcomingMovies =
    /\b(upcoming|coming soon|next release|releasing next|future movies?|future releases?|next month|next year|not released yet|releasing soon)\b/i.test(
      lower
    );

  // "what can I watch tonight", "what's on", "something to see"
  const wantsBrowse = /\b(watch|what'?s on|whats on|now playing|tonight|this weekend|something to (see|do))\b/i.test(lower);

  const wantsBestOrTop =
    /\b(best|top|highest rated|highest rating|greatest|finest|hit|favorite|recommend|recommended|suggestion|suggest)\b/i.test(
      lower
    );

  // Specific movie title candidate
  // Only treat the text as a title when nothing else claimed the question, so
  // "any concerts this weekend" or "how do I cancel" are not searched as movie names.
  const otherDomain =
    mentionsTrain || mentionsSports || mentionsGaming || mentionsEvent || needsBookings || needsRefunds ||
    needsCoupons || needsWallet || needsProfile || needsPayments || isGreeting || isBookingAttempt || isPolicyOrHelp ||
    wantsBestOrTop || isUpcomingMovies || wantsBrowse;
  let particularMovieCandidate = null;
  if (!otherDomain) {
    const found = extractMovieSearchTerm(text);
    if (found && found.split(/\s+/).length <= 6) particularMovieCandidate = found;
  }
  // "its runtime?" / "and the rating?" - no title in this message, use the one from earlier
  if (
    !particularMovieCandidate &&
    !otherDomain &&
    /\b(it|its|that|this|same|above)\b/i.test(lower)
  ) {
    particularMovieCandidate = lastMovieFromHistory(history);
  }

  const needsMovieCatalog =
    mentionsMovie ||
    wantsBrowse ||
    isUpcomingMovies ||
    particularMovieCandidate !== null ||
    wantsBestOrTop ||
    /\b(showing|now showing|releases|what movies|popular movies|playing movies|latest movies|what to watch)\b/i.test(lower) ||
    (isBookingAttempt && !mentionsTrain && !mentionsSports && !mentionsGaming);

  // Sports sub-intents
  const sportsKeyword = extractSportsKeyword(text, mentionsSports);
  const needsSports = mentionsSports || sportsKeyword !== null;

  // Gaming sub-intents
  const gamingKeyword = extractGamingKeyword(text);
  const needsGaming = mentionsGaming || gamingKeyword !== null;

  // Train sub-intents
  const trainRoute = extractTrainRoute(text);
  let trainKeyword = null;
  if (lower.includes("rajdhani")) trainKeyword = "Rajdhani";
  else if (lower.includes("shatabdi")) trainKeyword = "Shatabdi";
  else if (lower.includes("karnataka")) trainKeyword = "Karnataka";
  else if (lower.includes("coimbatore")) trainKeyword = "Coimbatore";
  else if (lower.includes("local")) trainKeyword = "Local";

  // Trains are not part of Epic AI: never queried, never answered
  const needsTrains = false;
  const asksAboutTrains = mentionsTrain || trainRoute !== null || trainKeyword !== null;

  // Events
  const needsEvents = mentionsEvent;
  const eventQuery = needsEvents ? extractEventQuery(text).query : null;
  const eventCategory = needsEvents ? extractEventCategory(text) : null;
  const wantsPastEvents = /\b(past|previous|completed|ended|earlier|last)\b/i.test(lower);

  // Policy / how-to questions need the knowledge base; pure data questions do not
  const hasDataIntent =
    needsBookings || needsRefunds || needsPayments || needsCoupons || needsWallet || needsProfile || needsMovieCatalog ||
    needsSports || needsGaming || needsTrains || needsEvents;
  const needsKnowledge = !isGreeting && (isPolicyOrHelp || !hasDataIntent);

  // Anything else: a personal question gets the user's whole account picture, an open
  // question gets a small look at what is on, so there is always something real to answer from.
  const noSpecificIntent = !hasDataIntent && !isGreeting;
  const needsSnapshot = noSpecificIntent && isPersonal;
  const needsOverview = noSpecificIntent && !isPersonal && !isPolicyOrHelp;

  return {
    isGreeting,
    needsBookings,
    selectedCategory,
    needsRefunds,
    needsCoupons,
    needsWallet,
    needsProfile,
    needsMovieCatalog,
    isUpcomingMovies,
    particularMovieCandidate,
    wantsBestOrTop,
    needsSports,
    sportsKeyword,
    needsGaming,
    gamingKeyword,
    needsTrains,
    asksAboutTrains,
    trainRoute,
    trainKeyword,
    needsPayments,
    needsSnapshot,
    needsOverview,
    needsEvents,
    eventQuery,
    eventCategory,
    wantsPastEvents,
    needsKnowledge,
    isBookingAttempt,
  };
}

/** Past replies carry whole card blocks; keep just their titles so the prompt stays small. */
function compactHistoryText(text = "") {
  const withoutCards = text.replace(/:::([a-z-]+)([\s\S]*?)(?::::|$)/g, (_, kind, body) => {
    const title = /^\s*(?:title|teams|trainName):\s*(.+)$/m.exec(body)?.[1]?.trim();
    return title ? `[${kind}: ${title}]` : "";
  });
  return withoutCards.length > 500 ? withoutCards.slice(0, 500) + "…" : withoutCards;
}

/**
 * Handle streaming chat orchestration with verified database grounding
 * @param {object} params
 * @param {string} params.message
 * @param {Array<{ role: string, text: string }>} params.history
 * @param {object|null} params.user
 * @param {(chunk: string) => void} params.onChunk
 * @param {() => void} params.onDone
 * @param {(error: Error) => void} params.onError
 */
export async function streamChatResponse({
  message,
  history = [],
  user = null,
  onChunk,
  onDone,
  onError,
}) {
  try {
    const userId = user?._id || user?.id || null;
    const userName = user?.name || null;
    const isAuthenticated = Boolean(userId);

    const intent = analyzeIntent(message, history);
    const dynamicUserData = {};

    const dbQueries = [];

    // 1. User Bookings (Movie, Train, Sports, Gaming)
    if (intent.needsBookings) {
      if (isAuthenticated) {
        // Query user's bookings (specific category or all categories for most recent)
        dbQueries.push(
          getUserBookings(userId, intent.selectedCategory, 3).then((res) => {
            dynamicUserData.user_bookings = res;
          })
        );
      } else {
        dynamicUserData.user_bookings = {
          authenticated: false,
          note: "User is not logged in. Tell the user to log in to view their bookings.",
        };
      }
    }

    // 2. Refunds
    if (intent.needsRefunds) {
      if (isAuthenticated) {
        dbQueries.push(
          getUserRefundStatus(userId).then((res) => {
            dynamicUserData.user_refunds = res;
          })
        );
      } else {
        dynamicUserData.user_refunds = {
          authenticated: false,
          note: "User is not logged in. Tell the user to log in to view their refund status.",
        };
      }
    }

    // 3. Coupons
    if (intent.needsCoupons) {
      if (isAuthenticated) {
        dbQueries.push(
          getUserCoupons(userId).then((res) => {
            dynamicUserData.user_coupons = res;
          })
        );
      } else {
        dynamicUserData.user_coupons = {
          authenticated: false,
          note: "User is not logged in. Tell the user to log in to view their personal coupons.",
        };
      }
    }

    // 4. Wallet & Profile
    if (intent.needsWallet || intent.needsProfile) {
      if (isAuthenticated) {
        dbQueries.push(
          getUserProfileAndWallet(userId).then((res) => {
            dynamicUserData.user_wallet_and_profile = res;
          })
        );
      } else {
        dynamicUserData.user_wallet_and_profile = {
          authenticated: false,
          note: "User is not logged in. Tell the user to log in to their EpicShow account to view their wallet balance and profile details.",
        };
      }
    }

    // 4b. Payments
    if (intent.needsPayments) {
      if (isAuthenticated) {
        dbQueries.push(getUserPayments(userId, 5).then((res) => { dynamicUserData.user_payments = res; }));
      } else {
        dynamicUserData.user_payments = { authenticated: false, note: "User is not logged in. Tell the user to log in to view their payments." };
      }
    }

    // 4c. Personal question with no clear topic: give the model the whole account picture
    if (intent.needsSnapshot) {
      if (isAuthenticated) {
        dbQueries.push(
          getUserProfileAndWallet(userId).then((res) => { dynamicUserData.user_wallet_and_profile = res; }),
          getUserBookings(userId, null, 3).then((res) => { dynamicUserData.user_bookings = res; }),
          getUserRefundStatus(userId).then((res) => { dynamicUserData.user_refunds = res; }),
          getUserPayments(userId, 3).then((res) => { dynamicUserData.user_payments = res; })
        );
      } else {
        dynamicUserData.account = { authenticated: false, note: "User is not logged in. If the question is about their account, tell them to log in." };
      }
    }

    // 4d. Open question: a small look at what is on right now
    if (intent.needsOverview) {
      dbQueries.push(
        searchMoviesInDb({ type: "playing", limit: 3 }).then((res) => { dynamicUserData.currently_playing_movies = res; }),
        searchEventsInDb({ limit: 3 }).then((res) => { dynamicUserData.event_search = res; })
      );
    }

    // 5. Movies Database Queries
    if (intent.isUpcomingMovies) {
      dbQueries.push(
        searchMoviesInDb({ type: "upcoming", limit: 6 }).then((res) => {
          dynamicUserData.upcoming_movies = res;
        })
      );
    } else if (intent.particularMovieCandidate) {
      // Query specific movie from DB
      dbQueries.push(
        searchMoviesInDb({ query: intent.particularMovieCandidate, limit: 3 }).then((res) => {
          dynamicUserData.movie_search_result = res;
        })
      );
    } else if (intent.wantsBestOrTop) {
      dbQueries.push(
        searchMoviesInDb({ type: "top_rated", limit: 3 }).then((res) => {
          dynamicUserData.top_rated_movies = res;
        })
      );
    } else if (intent.needsMovieCatalog) {
      dbQueries.push(
        searchMoviesInDb({ type: "playing", limit: 3 }).then((res) => {
          dynamicUserData.currently_playing_movies = res;
        })
      );
    }

    // 6. Sports Database Queries
    if (intent.needsSports) {
      dbQueries.push(
        searchSportsInDb({ query: intent.sportsKeyword, limit: 4 }).then((res) => {
          dynamicUserData.sports_matches = res;
        })
      );
    }

    // 7. Gaming Database Queries
    if (intent.needsGaming) {
      dbQueries.push(
        searchGamingInDb({ query: intent.gamingKeyword, limit: 4 }).then((res) => {
          dynamicUserData.gaming_events = res;
        })
      );
    }

    // 8. Train Database Queries
    if (intent.needsTrains) {
      dbQueries.push(
        searchTrainsInDb({
          from: intent.trainRoute?.from || null,
          to: intent.trainRoute?.to || null,
          query: intent.trainKeyword || null,
          limit: 4,
        }).then((res) => {
          dynamicUserData.train_schedule = res;
        })
      );
    }

    // 9. Events (approved + upcoming, with real ticket types and live availability)
    if (intent.needsEvents) {
      dbQueries.push(
        (async () => {
          const params = { category: intent.eventCategory, includePast: intent.wantsPastEvents, limit: 4 };
          let result = await searchEventsInDb({ ...params, query: intent.eventQuery });
          dynamicUserData.event_search = result;
          if (!result.found && intent.eventQuery) {
            // Nothing by that name: say so, but also show what is on
            dynamicUserData.other_upcoming_events = await searchEventsInDb({ ...params, query: null, limit: 3 });
          }
        })()
      );
    }

    // Knowledge search runs at the same time as the database lookups (it used to wait for them),
    // and is skipped entirely for questions that are pure data lookups.
    const knowledgePromise = intent.needsKnowledge
      ? retrieveKnowledge(message, 6)
          .then((chunks) => chunks.filter((c) => !/train|rail|irctc/i.test(`${c.file} ${c.category} ${c.title}`)).slice(0, 4))
          .catch(() => [])
      : Promise.resolve([]);

    const [knowledgeChunks] = await Promise.all([knowledgePromise, Promise.all(dbQueries)]);

    // 10. Build system prompt
    const systemInstruction = buildUserAiSystemPrompt({
      userName,
      isAuthenticated,
      isGreeting: intent.isGreeting,
      knowledgeChunks,
      dynamicUserData: Object.keys(dynamicUserData).length > 0 ? dynamicUserData : null,
      isBookingAttempt: intent.isBookingAttempt,
      asksAboutTrains: intent.asksAboutTrains,
    });

    // 11. Format conversation history
    const contents = [];
    const recentHistory = Array.isArray(history) ? history.slice(-6) : [];
    for (const h of recentHistory) {
      if (h.text && typeof h.text === "string") {
        contents.push({
          role: h.role === "assistant" ? "model" : "user",
          parts: [{ text: compactHistoryText(h.text) }],
        });
      }
    }

    // Append current user message
    contents.push({
      role: "user",
      parts: [{ text: message }],
    });

    // 12. Stream generated response with primary and fallback models
    const modelsToTry = [MODEL_GENERATION, ...FALLBACK_GENERATION_MODELS];
    let streamSuccess = false;
    let lastError = null;

    for (const modelName of modelsToTry) {
      try {
        const stream = await ai.models.generateContentStream({
          model: modelName,
          contents,
          config: {
            systemInstruction,
            temperature: 0.3, // Lower temperature to avoid hallucinations and adhere strictly to DB data
            maxOutputTokens: 1200,
          },
        });

        for await (const chunk of stream) {
          if (chunk.text) {
            onChunk(chunk.text);
          }
        }

        streamSuccess = true;
        break;
      } catch (err) {
        console.warn(`[User AI Service] Stream failed with model ${modelName}:`, err.message);
        lastError = err;
      }
    }

    if (!streamSuccess) {
      throw lastError || new Error("Failed to stream response from Gemini models.");
    }

    onDone();
  } catch (error) {
    console.error("[User AI Service] Stream chat error:", error.message);
    onError(error);
  }
}
