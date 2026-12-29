import { NextResponse } from "next/server";
import { dbConnect } from "@/lib/dbConnect";
import Product from "@/models/Product";
import { MAX_CANDIDATES, parsePreferences, recommend, scentKeys, type Candidate } from "@/lib/scent-finder";

// The shared MongoDB rate limiter writes counters. Keep this read-only route
// bounded per process without storing IP addresses or preferences.
let activeRequests = 0;
const MAX_CONCURRENT = 4;
const DEADLINE_MS = 6000;

const projection = [
  "-_id name slug isActive stock price hasVariants",
  "discount.type discount.value discount.isActive discount.startsAt discount.endsAt",
  "variants.price variants.stock variants.isActive variants.attributes.name variants.attributes.value",
  "fragranceFamily perfumeType longevity sillage season occasion topNotes heartNotes baseNotes",
].join(" ");

export async function GET(request: Request) {
  const preferences = parsePreferences(new URL(request.url).search);
  if (!preferences) {
    return NextResponse.json({ error: "گزینه‌های انتخاب‌شده معتبر نیستند." }, { status: 400 });
  }
  if (activeRequests >= MAX_CONCURRENT) {
    return NextResponse.json({ error: "لطفاً چند لحظه بعد دوباره تلاش کنید." }, { status: 503 });
  }
  const matches = scentKeys.filter(key => preferences[key]).map(key => ({ [key]: preferences[key] }));
  const evidence = [...scentKeys, "perfumeType", "sillage", "topNotes.0", "heartNotes.0", "baseNotes.0"];
  const controller = new AbortController();
  const deadline = performance.now() + DEADLINE_MS;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error("Scent finder timed out"));
    }, DEADLINE_MS);
  });
  const search = async () => {
    await dbConnect();
    controller.signal.throwIfAborted();
    const cursor = Product.find({
      isActive: true,
      stock: { $gt: 0 },
      $or: matches.length ? matches : evidence.map(key => ({ [key]: { $exists: true, $ne: null } })),
    }).select(projection).lean<Candidate[]>()
      // One extra row detects overflow. Never rank a truncated candidate set.
      .limit(MAX_CANDIDATES + 1).maxTimeMS(5000)
      .setOptions({ signal: controller.signal }).cursor({ batchSize: 64 });
    try {
      return await Promise.race([recommend(cursor, preferences, new Date(), controller.signal), timeout]);
    } finally {
      await cursor.close();
    }
  };
  activeRequests++;
  // Keep the slot until cleanup finishes, even if the response times out first.
  const work = search().finally(() => { activeRequests--; });
  try {
    const results = await Promise.race([work, timeout]);
    if (performance.now() >= deadline) throw new Error("Scent finder timed out");
    return NextResponse.json({ results }, { headers: { "Cache-Control": "no-store" } });
  } catch {
    return NextResponse.json({ error: "دریافت پیشنهادها ممکن نشد." }, { status: 503 });
  } finally {
    clearTimeout(timer!);
  }
}
