/* eslint-disable @typescript-eslint/no-require-imports */
/**
 * B6-A only: hermetic S3 identity and isolation preflight.
 * This file deliberately does not read dotenv files or inherit service
 * configuration.  The workflow supplies an explicit allow-list.
 */
const { S3Client, CreateBucketCommand, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const fs = require("node:fs");
const path = require("node:path");

const required = ["B6A_INVOCATION_PROVENANCE", "B6A_RUN_ID", "B6A_S3_ENDPOINT", "B6A_BUCKET", "B6A_ACCESS_KEY", "B6A_SECRET_KEY", "B6A_REGION", "B6A_MONGO_URI"];
function fail(message) { throw new Error(`B6A isolation failure: ${message}`); }
function loopback(url, name) {
  let parsed;
  try { parsed = new URL(url); } catch { fail(`${name} is not a URL`); }
  if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1") fail(`${name} must be literal http://127.0.0.1`);
  return parsed;
}
for (const key of required) if (!process.env[key]) fail(`${key} is missing`);
if (process.env.B6A_INVOCATION_PROVENANCE !== "ci-b6a-local") fail("invocation provenance is not CI-only");
const endpoint = loopback(process.env.B6A_S3_ENDPOINT, "B6A_S3_ENDPOINT");
if (!/^[0-9]+-[0-9]+$/.test(process.env.B6A_RUN_ID)) fail("run identity is invalid");
if (process.env.B6A_BUCKET !== `b6-${process.env.B6A_RUN_ID}`) fail("bucket is not run-scoped");
if (!/^b6-access-[a-z0-9-]{8,40}$/.test(process.env.B6A_ACCESS_KEY)) fail("access key is not synthetic");
if (!/^b6-secret-[a-z0-9-]{8,80}$/.test(process.env.B6A_SECRET_KEY)) fail("secret is not synthetic");
const mongo = new URL(process.env.B6A_MONGO_URI);
if (mongo.protocol !== "mongodb:" || mongo.hostname !== "127.0.0.1" || mongo.port !== "27018" || mongo.pathname !== "/marlooai" || mongo.search !== "?directConnection=true") fail("MongoDB target is not isolated loopback server");
if (process.env.MONGODB_URI !== process.env.B6A_MONGO_URI) fail("application MongoDB URI differs from verified target");
if (process.env.LIARA_BUCKET_NAME !== process.env.B6A_BUCKET || process.env.LIARA_ACCESS_KEY !== process.env.B6A_ACCESS_KEY || process.env.LIARA_SECRET_KEY !== process.env.B6A_SECRET_KEY) fail("application Storage identity differs from verified target");
if (process.env.LIARA_ENDPOINT && process.env.LIARA_ENDPOINT !== endpoint.href.replace(/\/$/, "")) fail("unexpected inherited LIARA_ENDPOINT");
if (process.env.NEXT_PUBLIC_LIARA_ENDPOINT && process.env.NEXT_PUBLIC_LIARA_ENDPOINT !== endpoint.href.replace(/\/$/, "")) fail("unexpected public storage endpoint");
if (process.env.TELEGRAM_BOT_TOKEN || process.env.SMS_IR_API_KEY || process.env.ZARINPAL_MERCHANT_ID) fail("real third-party credential present");
function assertNoDotenv(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith(".env")) fail("dotenv file exists in sanitized snapshot");
    if (entry.isDirectory() && entry.name !== "node_modules" && entry.name !== ".next") assertNoDotenv(path.join(dir, entry.name));
  }
}
assertNoDotenv(process.cwd());

const client = new S3Client({ endpoint: endpoint.href, region: process.env.B6A_REGION, forcePathStyle: true, credentials: { accessKeyId: process.env.B6A_ACCESS_KEY, secretAccessKey: process.env.B6A_SECRET_KEY } });
const key = `b6-sentinel/${process.pid}.txt`;
(async () => {
  await client.send(new CreateBucketCommand({ Bucket: process.env.B6A_BUCKET }));
  await client.send(new PutObjectCommand({ Bucket: process.env.B6A_BUCKET, Key: key, Body: "b6-synthetic-sentinel" }));
  const got = await client.send(new GetObjectCommand({ Bucket: process.env.B6A_BUCKET, Key: key }));
  const body = await got.Body.transformToString();
  if (body !== "b6-synthetic-sentinel") fail("sentinel identity read-back mismatch");
  await client.send(new DeleteObjectCommand({ Bucket: process.env.B6A_BUCKET, Key: key }));
  const listed = await client.send(new ListObjectsV2Command({ Bucket: process.env.B6A_BUCKET }));
  if ((listed.Contents || []).length !== 0) fail("synthetic bucket is not empty after sentinel cleanup");
  console.log(JSON.stringify({ event: "B6A_SENTINEL_PASS", endpoint: endpoint.href, bucket: process.env.B6A_BUCKET, objects: 0 }));
})().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
