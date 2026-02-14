const apiKey = process.env.GEMINI_API_KEY;
const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";

if (!apiKey) {
  console.error("Missing GEMINI_API_KEY");
  process.exit(2);
}

const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
  model.replace(/^models\//, "")
)}:generateContent`;

const body = {
  contents: [{ role: "user", parts: [{ text: "Reply with exactly: OK" }] }],
  generationConfig: { temperature: 0, maxOutputTokens: 16 },
};

try {
  const resp = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body),
  });

  const text = await resp.text();
  console.log("HTTP", resp.status);
  console.log(text);

  process.exit(resp.ok ? 0 : 1);
} catch (e) {
  console.error("fetch_error", e?.message || String(e));
  if (e?.cause) {
    console.error("cause", e.cause.code || "", e.cause.errno || "", e.cause.message || String(e.cause));
  }
  process.exit(1);
}
