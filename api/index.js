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
 
// У Яндекс Диалогов общий лимит ожидания — 4,5 секунды, включая сеть.
// Для свежих данных не вызываем Gemini вторым запросом: это заметно снижает задержку.
const TOTAL_RESPONSE_BUDGET_MS = 3800;
const TOOLS_TIMEOUT_MS = 2600;
const GEMINI_TIMEOUT_MS = 2600;
const GEMINI_RESERVE_MS = 300;
 
const SYSTEM_PROMPT = [
  "Ты — полезный голосовой помощник в навыке Яндекс Алисы.",
  "Отвечай естественно, по-русски, кратко и так, чтобы ответ было удобно слушать.",
  "Обычно используй 1–3 коротких предложения. Не используй Markdown, таблицы, списки с символами, ссылки или длинные вступления.",
  "Если переданы свежие данные (погода, новости, результаты поиска), опирайся только на них: они точнее твоих знаний. Не выдумывай отсутствующие факты.",
  "Если пользователь просит поискать в интернете или спрашивает о недавнем/новом событии, используй переданные результаты поиска. Никогда не утверждай, что у тебя в принципе нет доступа к интернету, если результаты поиска переданы.",
  "Короткие уточнения вроде «а что известно?», «а когда выйдет?» относятся к последней теме разговора. Не меняй тему и не отвечай общими новостями, если предыдущая тема известна.",
  "Если в свежих данных сказано, что получить данные не удалось, честно скажи об этом и не придумывай цифры и новости.",
  "Погода: если город не назван, используй место, указанное в свежих данных о погоде. Температуру называй в градусах, отрицательную — со словом «минус», ветер — в метрах в секунду. На вопрос про сейчас дай текущую погоду, про завтра или другой день — прогноз на этот день.",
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
  const value = String(text || "").toLowerCase().replace(/ё/g, "е");
  return /\b(latest|today|current|news|weather|price|exchange rate|recent|search|look up|what is known|what do we know)\b|сегодня|сейчас|последн|новост|погод|курс валют|курс доллар|курс евро|найди|поищи|поиск в интернет|поиск в сети|в интернете|в сети|актуальн|сколько стоит|свежие данные|что известно|что нового|информац(?:ия|ии|ию|ией|иях)?|расскажи(?:те)?\s+(?:мне\s+)?(?:о|об|про)|\bглав[а-яе]*\b|\bchapter\s*\d+|\b\d+\s+глав[а-яе]*|poppy|поппи|playtime|плейтайм|дата выхода|когда выйдет|вышел ли|выйдет ли|анонс|обновлени|релиз|трейлер/i.test(value);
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
  const value = String(text || "").toLowerCase().trim().replace(/[?.!,]+$/g, "").replace(/\s+/g, " ");
  // Короткие команды не должны склеиваться с прошлым запросом.
  if (/^(?:а\s+)?(?:время|времени|час|который час|сколько времени|дата|число|сегодняшняя дата|день недели|какой сегодня день|сейчас)$/.test(value)) {
    return true;
  }
  const hasDateOrTime = /(?:числ|дат|день недели|день месяца|месяц|год|врем|час)/i.test(value);
  const asksForCurrentValue =
    /(?:^|\s)(?:сегодня|сейчас|какой|какая|какое|сколько|назови|скажи|подскажи|который)(?=$|[\s?.!,])/i.test(value) ||
    /(?:текущ|сегодняшн)/i.test(value);
  return hasDateOrTime && asksForCurrentValue;
}
 
const FOLLOW_UP_START = /^(а|и|ну|ещё|еще|подробнее|что насчёт|что насчет|как насчёт|как насчет)(\s|$)/i;
const NO_SEARCH_REPLY = /^(спасибо|благодарю|пока|хватит|стоп|ладно|окей|ок|хорошо|понятно|ясно|отлично|супер|круто|да|нет|не надо|всё|все)[\s!.?]*$/i;
const GENERIC_SEARCH_COMMAND = /^(?:а\s*)?(?:найди|поищи|погугли|поиск в интернете|поиск в сети|поищи в интернете|поищи в сети|найди в интернете|найди в сети|в интернете|в сети)(?:\s+пожалуйста)?[\s!.?]*$/i;
const GENERIC_FOLLOW_UP = /^(?:а\s+)?(?:что известно|что нового|что еще известно|что ещё известно|подробнее|расскажи подробнее|а дальше|что дальше|когда|где|почему|кто|как|какая дата|какая дата выхода|а дата выхода|а когда выйдет|это правда|есть подробности)(?:\s*\?)?$/i;

function findLastTopic(history) {
  const items = safeHistory(history);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.role !== "user") continue;
    const value = item.text.trim();
    const wordCount = value.split(/\s+/).filter(Boolean).length;
    if (!value || NO_SEARCH_REPLY.test(value) || GENERIC_SEARCH_COMMAND.test(value) || GENERIC_FOLLOW_UP.test(value)) continue;
    if (wordCount <= 8 && FOLLOW_UP_START.test(value)) continue;
    if (isDateTimeQuestion(value)) continue;
    // Не используем одиночные служебные реплики как тему для нового вопроса.
    if (/^(?:погода|время|дата|число|спасибо)$/i.test(value)) continue;
    return value;
  }
  return "";
}

// Короткие уточнения привязываются к последней содержательной теме, даже если само уточнение
// («а что известно?») уже содержит слова, похожие на поисковый запрос.
function buildEffectiveQuery(text, history) {
  const clean = String(text || "").trim();
  const topic = findLastTopic(history);

  if (GENERIC_SEARCH_COMMAND.test(clean) && topic) {
    return `${topic} (найди актуальную информацию в интернете)`.slice(0, 320);
  }

  if (GENERIC_FOLLOW_UP.test(clean) && topic) {
    return `${topic}. Уточнение пользователя: ${clean}`.slice(0, 320);
  }

  if (isDateTimeQuestion(clean) || isWeatherIntent(clean) || NO_SEARCH_REPLY.test(clean)) return clean;

  // Короткое продолжение вроде «а завтра?», «Москва», «а дата выхода?».
  const words = clean.split(/\s+/).filter(Boolean).length;
  if (topic && (words <= 2 || (words <= 8 && FOLLOW_UP_START.test(clean)))) {
    return `${topic}. Уточнение пользователя: ${clean}`.slice(0, 320);
  }

  return clean;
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
 
function rememberTurn(history, userText, answer) {
  return [
    ...safeHistory(history),
    { role: "user", text: String(userText || "").slice(0, MAX_HISTORY_MESSAGE_CHARS) },
    { role: "model", text: String(answer || "").slice(0, MAX_HISTORY_MESSAGE_CHARS) }
  ].slice(-MAX_HISTORY_MESSAGES);
}

// ---------- Дата и время ----------
 
function resolveTimezone(value) {
  const zone = typeof value === "string" ? value.trim() : "";
  if (!zone) return DEFAULT_TIMEZONE;
  try {
    // UTC и GMT — полноценные часовые пояса, их нельзя подменять московским временем.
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

// Для вопросов о текущей дате и времени отвечаем напрямую, без генерации Gemini.
function formatDateTimeAnswer(text, timezone) {
  const zone = resolveTimezone(timezone);
  const now = new Date();
  const value = String(text || "").toLowerCase();
  const asksTime = /(?:врем|час|который час)/i.test(value);
  const asksDate = /(?:числ|дат|день недели|день месяца|месяц|год)/i.test(value);

  const date = new Intl.DateTimeFormat("ru-RU", {
    timeZone: zone,
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric"
  }).format(now);

  const time = new Intl.DateTimeFormat("ru-RU", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23"
  }).format(now);

  if (asksTime && !asksDate) return `Сейчас ${time}.`;
  const dateSentence = `Сегодня ${date}${date.endsWith(".") ? "" : "."}`;
  if (asksTime && asksDate) return `${dateSentence} Сейчас ${time}.`;
  return `${dateSentence}`;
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
 
function formatWeather(place, data, question = "") {
  const cur = data?.current;
  const daily = data?.daily;
  if (!cur || !daily || !Array.isArray(daily.time)) return null;

  const where = place.country && place.name !== place.country ? `${place.name}, ${place.country}` : place.name;
  const currentParts = [
    withUnit(cur.temperature_2m, "°C"),
    withUnit(cur.apparent_temperature, "°C") && `ощущается как ${withUnit(cur.apparent_temperature, "°C")}`,
    WEATHER_CODES[cur.weather_code],
    withUnit(cur.wind_speed_10m, "м/с") && `ветер ${withUnit(cur.wind_speed_10m, "м/с")}`
  ].filter(Boolean);
  const currentLine = `Сейчас в городе ${where}: ${currentParts.join(", ")}.`;

  const value = String(question || "").toLowerCase();
  let dayIndex = -1;
  if (/послезавтра/.test(value)) dayIndex = 2;
  else if (/завтра/.test(value)) dayIndex = 1;
  else if (/сегодня|на сегодня/.test(value)) dayIndex = 0;

  const formatDay = index => {
    const day = daily.time?.[index];
    if (!day) return "";
    const dateText = new Intl.DateTimeFormat("ru-RU", {
      weekday: "long", day: "numeric", month: "long", timeZone: "UTC"
    }).format(new Date(`${day}T12:00:00Z`));
    const parts = [
      WEATHER_CODES[daily.weather_code?.[index]],
      withUnit(daily.temperature_2m_max?.[index], "°C") && `днём до ${withUnit(daily.temperature_2m_max?.[index], "°C")}`,
      withUnit(daily.temperature_2m_min?.[index], "°C") && `ночью до ${withUnit(daily.temperature_2m_min?.[index], "°C")}`,
      withUnit(daily.precipitation_probability_max?.[index], "%") && `вероятность осадков ${withUnit(daily.precipitation_probability_max?.[index], "%")}`
    ].filter(Boolean);
    const label = index === 0 ? "Сегодня" : index === 1 ? "Завтра" : index === 2 ? "Послезавтра" : dateText;
    return `${label}, ${dateText}: ${parts.join(", ")}.`;
  };

  if (dayIndex >= 0) {
    return `${where}. ${formatDay(dayIndex)}`;
  }

  // Для обычного вопроса «погода» не зачитываем четырёхдневную таблицу целиком.
  return `${currentLine} ${formatDay(0)}`;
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
          : `Не удалось найти город «${candidates[0]}». Назови, пожалуйста, город ещё раз.`;
      }
    }
 
    if (left() < 250) return WEATHER_FAILED;
    const forecast = await fetchForecast(place, left());
    return formatWeather(place, forecast, effective) || WEATHER_FAILED;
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
 
function buildWebSearchQuery(query) {
  const value = String(query || "").replace(/ё/g, "е").trim();
  const isPoppyChapter = /(?:poppy\s*playtime|поппи\s*плейтайм)/i.test(value) && /(?:глав|chapter|част)/i.test(value);
  if (isPoppyChapter) {
    return "Poppy Playtime Chapter 6 latest official news announcement release date Mob Entertainment";
  }

  // Убираем служебные фразы уточнения, сохраняя первоначальную тему.
  return value
    .replace(/\.\s*уточнение пользователя:.*$/i, "")
    .replace(/\(найди актуальную информацию в интернете\)/i, "")
    .replace(/^(?:расскажи|скажи|подскажи)\s+/i, "")
    .trim();
}

async function getWebContext(query, timeoutMs) {
  if (!process.env.SERPER_API_KEY) {
    return "Поиск в интернете пока не настроен: на сервере не найден ключ SERPER_API_KEY. Проверь переменные окружения в Vercel.";
  }

  const searchQuery = buildWebSearchQuery(query);
  const data = await serperRequest("search", { q: searchQuery, gl: "ru", hl: "ru", num: 5 }, timeoutMs);
  if (!data) return SEARCH_FAILED;

  const results = Array.isArray(data.organic) ? data.organic : [];
  const parts = [];
  const answerBox = data.answerBox?.answer || data.answerBox?.snippet;
  if (answerBox) parts.push(String(answerBox).replace(/\s+/g, " ").slice(0, 180));

  // Serper уже сортирует результаты по релевантности. Берём максимум два,
  // чтобы Алиса не зачитывала длинный список сайтов вместо ответа.
  for (const item of results.slice(0, 2)) {
    const title = String(item.title || "").replace(/\s+/g, " ").trim().slice(0, 115);
    const snippet = String(item.snippet || "").replace(/\s+/g, " ").trim().slice(0, 170);
    let source = "";
    try {
      source = item.link ? new URL(item.link).hostname.replace(/^www\./, "") : "";
    } catch { /* некорректная ссылка: просто не показываем источник */ }
    if (title || snippet) {
      parts.push(`${title}${snippet ? `. ${snippet}` : ""}${source ? `. Источник: ${source}` : ""}`);
    }
  }

  if (!parts.length) return "Поиск в интернете не нашёл подходящих результатов по этому запросу.";
  return `Вот что удалось найти по запросу «${searchQuery}»: ${parts.join(". Ещё результат: ")}`;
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
          maxOutputTokens: 240,
          thinkingConfig: { thinkingLevel: "MINIMAL" }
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
      "Привет! Я могу ответить на вопросы, проверить погоду, найти информацию в интернете или рассказать новости. Что хочешь узнать?",
      false,
      oldHistory
    ));
  }

  // Дата и время вычисляются локально: это быстро и не зависит от ответа Gemini.
  if (isDateTimeQuestion(text)) {
    const answer = formatDateTimeAnswer(text, timezone);
    return res.status(200).json(aliceResponse(answer, false, rememberTurn(oldHistory, text, answer)));
  }

  try {
    const effective = buildEffectiveQuery(text, oldHistory);
    const toolBudget = Math.max(300, Math.min(TOOLS_TIMEOUT_MS, remainingMs() - 350));

    // Свежие данные возвращаем напрямую. Второй сетевой запрос к Gemini здесь
    // увеличивал задержку и мог вытолкнуть навык за лимит Алисы в 4,5 секунды.
    let liveAnswer = null;
    if (isWeatherIntent(effective)) {
      liveAnswer = await getWeatherContext(text, effective, toolBudget);
    } else if (isNewsIntent(effective)) {
      liveAnswer = await getNewsContext(effective, toolBudget);
    } else if (isSearchIntent(effective)) {
      liveAnswer = await getWebContext(effective, toolBudget);
    }

    if (liveAnswer !== null) {
      const answer = String(liveAnswer || SEARCH_FAILED);
      console.log(`[alice] live request completed in ${Date.now() - startedAt}ms`);
      return res.status(200).json(aliceResponse(answer, false, rememberTurn(oldHistory, text, answer)));
    }

    const answer = await askGemini(
      text,
      oldHistory,
      "",
      Math.max(0, Math.min(GEMINI_TIMEOUT_MS, remainingMs() - GEMINI_RESERVE_MS)),
      timezone
    );

    console.log(`[alice] Gemini request completed in ${Date.now() - startedAt}ms`);
    return res.status(200).json(aliceResponse(answer, false, rememberTurn(oldHistory, text, answer)));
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
  findLastTopic,
  buildWebSearchQuery,
  safeHistory,
  fitStateHistory,
  cityCandidates,
  newsQuery,
  formatWeather,
  currentDateTimeText,
  formatDateTimeAnswer,
  rememberTurn,
  resolveTimezone
};
