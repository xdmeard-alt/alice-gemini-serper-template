// Голосовой помощник для Яндекс Алисы: Gemini + погода (Open-Meteo) + новости и поиск (Serper).
// Настроен для жителя Сочи: время и погода по умолчанию — Сочи (Europe/Moscow).

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_TIMEZONE = "Europe/Moscow"; // Сочи живёт по московскому времени
const HOME_PLACE = { name: "Сочи", country: "Россия", latitude: 43.5855, longitude: 39.7231 };

const MAX_HISTORY_MESSAGES = 8;
const MAX_HISTORY_MESSAGE_CHARS = 1200;
const MAX_ALICE_TEXT = 1024;
// Яндекс отклоняет ответ, если session_state больше 1 КБ.
// Кириллица занимает 2 байта на символ, поэтому храним только короткий хвост диалога.
const MAX_STATE_BYTES = 800;
const MAX_STATE_MESSAGE_CHARS = 160;

// Алиса ждёт ответ не дольше 4,5 секунды: оставляем запас.
const TOTAL_RESPONSE_BUDGET_MS = 3600;
const TOOLS_TIMEOUT_MS = 1300; // погода, новости и поиск работают параллельно в этом окне
const GEMINI_TIMEOUT_MS = 2500;
const GEMINI_RESERVE_MS = 400;

const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы. Пользователь живёт в Сочи.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами, ссылки или длинные вступления.",
  "Если переданы свежие данные (погода, новости, результаты поиска), опирайся только на них: они точнее твоих знаний. Не выдумывай отсутствующие факты.",
  "Если в свежих данных сказано, что получить данные не удалось, честно скажи об этом и не придумывай цифры и новости.",
  "Погода: если город не назван, это Сочи. Температуру называй в градусах, отрицательную — со словом «минус», ветер — в метрах в секунду. На вопрос про сейчас дай текущую погоду, про завтра или другой день — прогноз на этот день.",
  "Новости: перескажи 2–3 самые важные и свежие новости по теме, по одной-две фразы на каждую, назови источник и когда это было. Если новости старше суток, скажи об этом.",
  "Если не знаешь ответа, честно скажи об этом."
].join(" ");

// Коды погоды WMO, которые отдаёт Open-Meteo.
const WEATHER_CODES = {
  0: "ясно", 1: "преимущественно ясно", 2: "переменная облачность", 3: "пасмурно",
  45: "туман", 48: "изморозь и туман",
  51: "слабая морось", 53: "морось", 55: "сильная морось",
  56: "ледяная морось", 57: "сильная ледяная морось",
  61: "небольшой дождь", 63: "дождь", 65: "сильный дождь",
  66: "ледяной дождь", 67: "сильный ледяной дождь",
  71: "небольшой снег", 73: "снег", 75: "сильный снег", 77: "снежная крупа",
  80: "небольшие ливни", 81: "ливни", 82: "сильные ливни",
  85: "небольшой снегопад", 86: "сильный снегопад",
  95: "гроза", 96: "гроза с градом", 99: "сильная гроза с градом"
};

const WEATHER_FAILED = "Погода: получить данные не удалось.";
const NEWS_FAILED = "Свежие новости: получить их не удалось или по этой теме ничего не нашлось.";
const SEARCH_FAILED = "Поиск в интернете: результатов получить не удалось.";

function aliceResponse(text, endSession = false, history = []) {
  return {
    version: "1.0",
    response: {
      text: fitAliceText(text),
      end_session: endSession
    },
    session_state: { history: fitStateHistory(history) }
  };
}

function fitAliceText(value) {
  const text = String(value ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();

  if (text.length <= MAX_ALICE_TEXT) return text || "Не удалось подготовить ответ.";

  const candidate = text.slice(0, MAX_ALICE_TEXT - 1);
  const sentenceEnd = Math.max(
    candidate.lastIndexOf(". "),
    candidate.lastIndexOf("! "),
    candidate.lastIndexOf("? ")
  );
  if (sentenceEnd >= 300) return candidate.slice(0, sentenceEnd + 1).trim();

  const lastSpace = candidate.lastIndexOf(" ");
  return (lastSpace > 200 ? candidate.slice(0, lastSpace) : candidate).trim() + "…";
}

// ---------- Что хочет пользователь ----------

function isSearchIntent(text) {
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up)\b|сегодня|сейчас|последн|новост|погод|курс валют|курс доллар|курс евро|найди|поищи|актуальн|сколько стоит|свежие данные/i.test(text);
}

function isWeatherIntent(text) {
  return /погод|метео|температур|градус|прогноз|дожд|ливн|гроз|ветер|ветр|снег|зонт|жарко|холодно/i.test(text);
}

function isNewsIntent(text) {
  return /новост|что нового|что новенького|что происходит|что случилось|что произошло|последние события|свежие события|сводк/i.test(text);
}

function hasLiveIntent(text) {
  return isSearchIntent(text) || isWeatherIntent(text) || isNewsIntent(text);
}

// Вопросы про дату и время не нужно искать в интернете: ответ берётся из системной подсказки.
function isDateTimeQuestion(text) {
  return /(?:какое|какой|какая|который|сколько)\s+(?:сейчас\s+|сегодня\s+)?(?:число|дата|день недели|день|месяц|год|час|время|времени)(?:\s+сейчас|\s+сегодня)?[\s?.!]*$/i.test(String(text || "").trim());
}

const FOLLOW_UP_START = /^(а|и|ну|ещё|еще|подробнее|что насчёт|что насчет|как насчёт|как насчет)(\s|$)/i;
const NO_SEARCH_REPLY = /^(спасибо|благодарю|пока|хватит|стоп|ладно|окей|ок|хорошо|понятно|ясно|отлично|супер|круто|да|нет|не надо|всё|все)[\s!.?]*$/i;

// Короткое продолжение («а завтра?», «Москва», «а про Китай») склеивается с прошлым вопросом.
function buildEffectiveQuery(text, history) {
  if (hasLiveIntent(text) || NO_SEARCH_REPLY.test(text.trim())) return text;
  const lastUser = [...safeHistory(history)].reverse().find(item => item.role === "user");
  if (!lastUser || !hasLiveIntent(lastUser.text)) return text;
  const words = text.split(/\s+/).filter(Boolean).length;
  if (words <= 2 || (words <= 8 && FOLLOW_UP_START.test(text.trim()))) {
    return `${lastUser.text} ${text}`.slice(0, 240);
  }
  return text;
}

// ---------- История диалога ----------

function safeHistory(history) {
  if (!Array.isArray(history)) return [];
  return history
    .filter(item => item && (item.role === "user" || item.role === "model") && typeof item.text === "string")
    .slice(-MAX_HISTORY_MESSAGES)
    .map(item => ({ role: item.role, text: item.text.slice(0, MAX_HISTORY_MESSAGE_CHARS) }));
}

// Укорачивает историю так, чтобы session_state гарантированно влезал в лимит Яндекса.
function fitStateHistory(history) {
  const items = safeHistory(history).map(item => ({
    role: item.role,
    text: item.text.slice(0, MAX_STATE_MESSAGE_CHARS)
  }));
  const size = list => Buffer.byteLength(JSON.stringify({ history: list }), "utf8");
  while (items.length && size(items) > MAX_STATE_BYTES) items.shift();
  // Gemini ожидает, что диалог начинается с реплики пользователя.
  while (items.length && items[0].role !== "user") items.shift();
  return items;
}

// ---------- Дата и время ----------

function resolveTimezone(value) {
  const zone = typeof value === "string" ? value.trim() : "";
  if (!zone || /^(utc|gmt|etc\/utc|etc\/gmt)$/i.test(zone)) return DEFAULT_TIMEZONE;
  try {
    new Intl.DateTimeFormat("ru-RU", { timeZone: zone });
    return zone;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

function currentDateTimeText(timezone) {
  return new Intl.DateTimeFormat("ru-RU", {
    timeZone: timezone,
    dateStyle: "full",
    timeStyle: "short"
  }).format(new Date());
}

// ---------- Сеть ----------

async function fetchJson(url, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    const data = await response.json().catch(() => ({}));
    return { response, data };
  } finally {
    clearTimeout(timer);
  }
}

// ---------- Погода (Open-Meteo, ключ не нужен) ----------

const CITY_PREPOSITIONS = new Set(["в", "во", "для", "по", "около", "возле", "на"]);
const NOT_A_CITY = new Set([
  "сейчас", "сегодня", "завтра", "послезавтра", "вчера", "выходные", "выходных", "этот", "эти", "эту", "это", "этом",
  "этих", "этой", "ближайшие", "ближайший", "ближайшую", "ближайшее", "ближайшем", "течение", "неделю", "недели",
  "неделе", "мире", "мир", "целом", "общем", "такую", "такой", "такое", "нашем", "нашей", "моём", "моем", "вечером",
  "утром", "днём", "днем", "ночью", "понедельник", "вторник", "среду", "четверг", "пятницу", "субботу", "воскресенье",
  "данный", "данное", "текущий", "реальном", "конце", "начале", "следующие", "следующую", "следующий", "улице", "дворе",
  "улицу", "доме", "дом", "городе", "нас", "меня", "тебя", "мой", "моё", "обед", "день", "дня", "часов", "часа", "час",
  "минут", "сколько", "как", "какая", "какой", "какое", "будет", "ли", "что", "там", "тут", "здесь", "наш", "нам",
  "вас", "дождь", "снег", "ветер", "жара", "жару", "холод", "гроза", "ливень", "град", "туман", "погода", "погоду",
  "погоде", "прогноз", "прогнозе", "горах", "лесу", "море", "моря"
]);

function normalizeWords(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[.,!?;:«»"“”()]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function isPlaceWord(word) {
  return /^[a-zа-яё][a-zа-яё-]+$/i.test(word) && !NOT_A_CITY.has(word) && !CITY_PREPOSITIONS.has(word);
}

// Возвращает варианты названия города из фразы («в Нижнем Новгороде» -> ["нижнем новгороде", "нижнем"]).
function cityCandidates(text, wholeReply = false) {
  const words = normalizeWords(text);
  for (let i = 0; i < words.length - 1; i++) {
    if (!CITY_PREPOSITIONS.has(words[i])) continue;
    const first = words[i + 1];
    if (!isPlaceWord(first)) continue;
    const second = words[i + 2];
    return unique([second && isPlaceWord(second) ? `${first} ${second}` : null, first]);
  }
  // Ответ одним-тремя словами на вопрос «какой город?».
  if (wholeReply && words.length > 0 && words.length <= 3 && words.every(isPlaceWord)) {
    return unique([words.join(" "), words[0]]);
  }
  return [];
}

async function geocodeCity(candidates, timeoutMs) {
  const startedAt = Date.now();
  // Если слово стоит в падеже («Москве»), пробуем ещё и укороченный вариант.
  const variants = unique([...candidates, ...candidates.filter(c => c.length > 5).map(c => c.slice(0, -1))]);
  for (const name of variants) {
    const left = timeoutMs - (Date.now() - startedAt);
    if (left < 200) break;
    try {
      const params = new URLSearchParams({ name, count: "1", language: "ru", format: "json" });
      const { response, data } = await fetchJson(
        `https://geocoding-api.open-meteo.com/v1/search?${params}`,
        {},
        left
      );
      if (!response.ok) continue;
      const hit = Array.isArray(data?.results) ? data.results[0] : null;
      if (hit && typeof hit.latitude === "number" && typeof hit.longitude === "number") {
        return { name: hit.name || name, country: hit.country || "", latitude: hit.latitude, longitude: hit.longitude };
      }
    } catch {
      break;
    }
  }
  return null;
}

async function fetchForecast(place, timeoutMs) {
  const params = new URLSearchParams({
    latitude: String(place.latitude),
    longitude: String(place.longitude),
    current: "temperature_2m,apparent_temperature,relative_humidity_2m,precipitation,weather_code,wind_speed_10m,wind_gusts_10m",
    daily: "weather_code,temperature_2m_max,temperature_2m_min,precipitation_sum,precipitation_probability_max,wind_speed_10m_max",
    wind_speed_unit: "ms",
    timezone: "auto",
    forecast_days: "4"
  });
  const { response, data } = await fetchJson(`https://api.open-meteo.com/v1/forecast?${params}`, {}, timeoutMs);
  if (!response.ok) throw new Error(`OPEN_METEO_HTTP_${response.status}`);
  return data;
}

const roundNum = value => (typeof value === "number" && Number.isFinite(value) ? Math.round(value) : null);
const withUnit = (value, unit) => (roundNum(value) === null ? null : `${roundNum(value)} ${unit}`);

function formatWeather(place, data) {
  const cur = data?.current;
  const daily = data?.daily;
  if (!cur || !daily || !Array.isArray(daily.time)) return null;

  const where = place.country && place.name !== place.country ? `${place.name}, ${place.country}` : place.name;
  const lines = [`Погода: ${where}. Данные Open-Meteo, местное время ${String(cur.time || "").replace("T", " ")}.`];

  const now = [
    withUnit(cur.temperature_2m, "°C"),
    withUnit(cur.apparent_temperature, "°C") && `ощущается как ${withUnit(cur.apparent_temperature, "°C")}`,
    WEATHER_CODES[cur.weather_code],
    withUnit(cur.wind_speed_10m, "м/с") && `ветер ${withUnit(cur.wind_speed_10m, "м/с")}`,
    withUnit(cur.wind_gusts_10m, "м/с") && `порывы до ${withUnit(cur.wind_gusts_10m, "м/с")}`,
    withUnit(cur.relative_humidity_2m, "%") && `влажность ${withUnit(cur.relative_humidity_2m, "%")}`
  ].filter(Boolean);
  lines.push(`Сейчас: ${now.join(", ")}.`);

  const labels = ["Сегодня", "Завтра", "Послезавтра"];
  daily.time.slice(0, 4).forEach((day, i) => {
    const dateText = new Intl.DateTimeFormat("ru-RU", {
      weekday: "long", day: "numeric", month: "long", timeZone: "UTC"
    }).format(new Date(`${day}T12:00:00Z`));
    const parts = [
      WEATHER_CODES[daily.weather_code?.[i]],
      withUnit(daily.temperature_2m_max?.[i], "°C") && `днём до ${withUnit(daily.temperature_2m_max?.[i], "°C")}`,
      withUnit(daily.temperature_2m_min?.[i], "°C") && `ночью до ${withUnit(daily.temperature_2m_min?.[i], "°C")}`,
      withUnit(daily.precipitation_probability_max?.[i], "%") && `вероятность осадков ${withUnit(daily.precipitation_probability_max?.[i], "%")}`,
      typeof daily.precipitation_sum?.[i] === "number" && daily.precipitation_sum[i] > 0 && `осадков ${daily.precipitation_sum[i].toFixed(1)} мм`,
      withUnit(daily.wind_speed_10m_max?.[i], "м/с") && `ветер до ${withUnit(daily.wind_speed_10m_max?.[i], "м/с")}`
    ].filter(Boolean);
    lines.push(`${labels[i] || "Через 3 дня"} (${dateText}): ${parts.join(", ")}.`);
  });

  return lines.join("\n");
}

async function getWeatherContext(text, effective, timeoutMs) {
  const startedAt = Date.now();
  const left = () => timeoutMs - (Date.now() - startedAt);
  try {
    let candidates = cityCandidates(text);
    if (!candidates.length && effective !== text) candidates = cityCandidates(text, true);
    if (!candidates.length && effective !== text) candidates = cityCandidates(effective);

    let place = HOME_PLACE;
    if (candidates.length && !candidates.includes("сочи")) {
      place = await geocodeCity(candidates, left());
      if (!place) {
        return left() < 250
          ? WEATHER_FAILED
          : `Погода: город «${candidates[0]}» не удалось найти. Скажи пользователю, что не нашла такой город, и попроси назвать его ещё раз.`;
      }
    }

    if (left() < 250) return WEATHER_FAILED;
    const forecast = await fetchForecast(place, left());
    return formatWeather(place, forecast) || WEATHER_FAILED;
  } catch (error) {
    console.warn("Weather request failed:", error?.name || error?.message || "unknown error");
    return WEATHER_FAILED;
  }
}

// ---------- Новости и поиск (Serper) ----------

async function serperRequest(endpoint, payload, timeoutMs) {
  const key = process.env.SERPER_API_KEY;
  if (!key || timeoutMs < 200) return null;
  try {
    const { response, data } = await fetchJson(
      `https://google.serper.dev/${endpoint}`,
      {
        method: "POST",
        headers: {
          "X-API-KEY": key,
          "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
      },
      timeoutMs
    );
    if (!response.ok) {
      console.warn(`Serper ${endpoint} failed with HTTP`, response.status);
      return null;
    }
    return data;
  } catch {
    console.warn(`Serper ${endpoint} did not finish in time; continuing without it.`);
    return null;
  }
}

const NEWS_FILLER = new Set([
  "расскажи", "скажи", "подскажи", "алиса", "пожалуйста", "какие", "какая", "какой", "что", "нового", "новое",
  "новенького", "новости", "новость", "последние", "последняя", "свежие", "свежая", "самые", "главные", "важные",
  "происходит", "случилось", "произошло", "события", "событий", "сегодня", "сейчас", "про", "об", "о", "в", "во",
  "мире", "мир", "по", "на", "тему", "теме", "за", "сводка", "сводку", "и", "а", "ещё", "еще", "есть", "там"
]);

function newsQuery(text) {
  const topic = String(text || "")
    .toLowerCase()
    .split(/[\s,.!?;:«»"“”()]+/)
    .filter(word => word && !NEWS_FILLER.has(word))
    .join(" ");
  return topic.length >= 3 ? `${topic} новости` : "главные новости мира";
}

function formatNewsItem(item, index) {
  const title = String(item.title || "").slice(0, 160);
  const source = String(item.source || "").slice(0, 60);
  const date = String(item.date || "").slice(0, 40);
  const snippet = String(item.snippet || "").slice(0, 220);
  const meta = [source, date].filter(Boolean).join(", ");
  return `${index + 1}. ${title}${meta ? ` (${meta})` : ""}${snippet ? `: ${snippet}` : ""}`;
}

async function getNewsContext(text, timeoutMs) {
  if (!process.env.SERPER_API_KEY) return NEWS_FAILED;
  const startedAt = Date.now();
  const query = newsQuery(text);
  const worldwide = /в мире|мировы|за рубеж|международн/i.test(text);

  // Сначала новости за сутки, если их нет — за неделю.
  for (const tbs of ["qdr:d", "qdr:w"]) {
    const left = timeoutMs - (Date.now() - startedAt);
    if (left < 300) break;
    const payload = { q: query, hl: "ru", num: 5, tbs };
    if (!worldwide) payload.gl = "ru";
    const data = await serperRequest("news", payload, left);
    if (data === null) break;
    const items = (Array.isArray(data.news) ? data.news : []).slice(0, 5).map(formatNewsItem);
    if (items.length) {
      const period = tbs === "qdr:d" ? "за последние сутки" : "за последнюю неделю";
      return `Свежие новости по запросу «${query}» (Google News, ${period}):\n${items.join("\n")}`;
    }
  }
  return NEWS_FAILED;
}

async function getWebContext(query, timeoutMs) {
  if (!process.env.SERPER_API_KEY) return "";
  const data = await serperRequest("search", { q: query, gl: "ru", hl: "ru", num: 3 }, timeoutMs);
  if (!data) return SEARCH_FAILED;

  const items = (Array.isArray(data.organic) ? data.organic : [])
    .slice(0, 3)
    .map((item, i) => {
      const title = String(item.title || "").slice(0, 180);
      const snippet = String(item.snippet || "").slice(0, 350);
      return `${i + 1}. ${title}: ${snippet}`.trim();
    });

  // Для курса валют и похожих запросов Google часто отдаёт структурированный блок без полей answer/snippet.
  const box = data.answerBox;
  const answerBox = box?.answer || box?.snippet || (box && typeof box === "object" ? JSON.stringify(box) : "");
  if (answerBox) items.unshift(`Краткий ответ поисковика: ${String(answerBox).slice(0, 350)}`);
  return items.length
    ? `Результаты поиска в интернете:\n${items.join("\n")}`
    : "Поиск в интернете ничего не нашёл по этому запросу.";
}

// Собирает свежие данные: погода, новости и поиск работают параллельно.
async function gatherContext(text, effective, timeoutMs) {
  const wantsWeather = isWeatherIntent(effective);
  const wantsNews = isNewsIntent(effective);
  const wantsWeb = !wantsWeather && !wantsNews && isSearchIntent(effective);
  if (!wantsWeather && !wantsNews && !wantsWeb) return "";

  const tasks = [];
  if (wantsWeather) tasks.push(getWeatherContext(text, effective, timeoutMs));
  if (wantsNews) tasks.push(getNewsContext(effective, timeoutMs));
  if (wantsWeb) tasks.push(getWebContext(effective, timeoutMs));
  const parts = await Promise.all(tasks);
  return parts.filter(Boolean).join("\n\n");
}

// ---------- Gemini ----------

async function askGemini(text, history, context, timeoutMs, timezone) {
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error("MISSING_GEMINI_KEY");
  if (timeoutMs < 250) throw new Error("TIME_BUDGET_EXHAUSTED");

  const model = String(process.env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error("INVALID_MODEL_NAME");

  const zone = resolveTimezone(timezone);
  const systemText =
    `${SYSTEM_PROMPT} ` +
    `Тебя запускает языковая модель ${model} от Google (семейство Gemini). Если спрашивают, на какой модели ты работаешь, назови её. ` +
    `Сейчас у пользователя: ${currentDateTimeText(zone)} (часовой пояс ${zone}). Всегда считай эту дату текущей. ` +
    "Используй её, когда спрашивают про сегодняшнее число, день недели, месяц, год или время, а также для слов «сегодня», «завтра» и «вчера».";

  const contents = safeHistory(history).map(item => ({
    role: item.role,
    parts: [{ text: item.text }]
  }));

  const prompt = context
    ? `${text}\n\nСвежие данные (получены только что, используй их вместо своих знаний):\n${context}\nИспользуй только то, что относится к вопросу.`
    : text;
  contents.push({ role: "user", parts: [{ text: prompt }] });

  const { response, data } = await fetchJson(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": key
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemText }] },
        contents,
        generationConfig: {
          temperature: 0.5,
          maxOutputTokens: 400
        }
      })
    },
    Math.min(GEMINI_TIMEOUT_MS, timeoutMs)
  );

  if (!response.ok) {
    const status = Number(response.status);
    console.error("Gemini request failed with HTTP", status);
    if (status === 401 || status === 403) throw new Error("GEMINI_KEY_REJECTED");
    if (status === 429) throw new Error("GEMINI_QUOTA");
    throw new Error("GEMINI_REQUEST_FAILED");
  }

  const candidate = data?.candidates?.[0];
  const answer = (candidate?.content?.parts || [])
    .map(part => typeof part.text === "string" ? part.text : "")
    .join("")
    .trim();

  if (!answer) {
    if (data?.promptFeedback?.blockReason) throw new Error("GEMINI_BLOCKED");
    throw new Error("GEMINI_EMPTY_RESPONSE");
  }
  if (candidate?.finishReason === "MAX_TOKENS") {
    console.warn("Gemini reached the output token limit.");
  }
  return answer;
}

function errorForUser(error) {
  switch (error?.message) {
    case "MISSING_GEMINI_KEY":
      return "Сервер пока не настроен. Проверьте переменную GEMINI_API_KEY в настройках Vercel.";
    case "GEMINI_KEY_REJECTED":
      return "Не удалось подключиться к Gemini. Проверьте API-ключ в настройках Vercel.";
    case "GEMINI_QUOTA":
      return "Сейчас превышен лимит запросов к Gemini. Попробуйте немного позже.";
    case "GEMINI_BLOCKED":
      return "Я не смогла обработать этот запрос. Попробуйте спросить иначе.";
    case "TIME_BUDGET_EXHAUSTED":
      return "Не успела подготовить ответ. Попробуйте задать вопрос ещё раз, чуть короче.";
    default:
      return "Не получилось получить ответ от нейросети. Попробуйте ещё раз чуть позже.";
  }
}

export default async function handler(req, res) {
  if (req.method === "GET") {
    return res.status(200).json({
      ok: true,
      service: "alice-gemini-serper",
      message: "Webhook is ready. Yandex Dialogs should send POST requests to /api."
    });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  const startedAt = Date.now();
  const remainingMs = () => TOTAL_RESPONSE_BUDGET_MS - (Date.now() - startedAt);
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const text = String(body?.request?.command || body?.request?.original_utterance || "").trim();
  const oldHistory = safeHistory(body?.state?.session?.history);
  const timezone = body?.meta?.timezone;

  if (!text) {
    return res.status(200).json(aliceResponse(
      "Привет! Я могу ответить на вопрос, назвать погоду или рассказать последние новости. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  try {
    let context = "";
    if (!isDateTimeQuestion(text)) {
      const effective = buildEffectiveQuery(text, oldHistory);
      const toolsBudget = Math.min(TOOLS_TIMEOUT_MS, Math.max(0, remainingMs() - 2200));
      context = await gatherContext(text, effective, toolsBudget);
    }

    const answer = await askGemini(
      text,
      oldHistory,
      context,
      Math.max(0, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - GEMINI_RESERVE_MS)),
      timezone
    );

    const history = [
      ...oldHistory,
      { role: "user", text: text.slice(0, MAX_HISTORY_MESSAGE_CHARS) },
      { role: "model", text: answer.slice(0, MAX_HISTORY_MESSAGE_CHARS) }
    ].slice(-MAX_HISTORY_MESSAGES);

    return res.status(200).json(aliceResponse(answer, false, history));
  } catch (error) {
    const safeError = error?.name === "AbortError" ? new Error("TIME_BUDGET_EXHAUSTED") : error;
    console.warn("Alice webhook returned a fallback response:", safeError?.message || "unknown error");
    return res.status(200).json(aliceResponse(errorForUser(safeError), false, oldHistory));
  }
}

export {
  aliceResponse,
  fitAliceText,
  isSearchIntent,
  isWeatherIntent,
  isNewsIntent,
  isDateTimeQuestion,
  buildEffectiveQuery,
  safeHistory,
  fitStateHistory,
  cityCandidates,
  newsQuery,
  formatWeather,
  currentDateTimeText,
  resolveTimezone
};
