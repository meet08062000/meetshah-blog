const MAX_SLUG_LEN = 200;
const MAX_NAME_LEN = 80;
const MIN_BODY_LEN = 2;
const MAX_BODY_LEN = 3000;
const MAX_URLS_ALLOWED = 2;
const MIN_SUBMIT_DELAY_MS = 1500;
const MAX_COMMENTS_RETURNED = 100;

function jsonResponse(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store",
    },
  });
}

function normalizeSlug(raw) {
  if (typeof raw !== "string") return null;
  const cleaned = raw.trim().split("?")[0].split("#")[0];
  if (!cleaned.startsWith("/") || cleaned.length > MAX_SLUG_LEN) return null;
  if (cleaned === "/") return "/";
  return cleaned.endsWith("/") ? cleaned : `${cleaned}/`;
}

function sanitizeText(raw, { multiline = false } = {}) {
  if (typeof raw !== "string") return "";
  const normalized = raw.replace(/\r\n?/g, "\n");
  const withoutControl = multiline
    ? normalized.replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
    : normalized.replace(/[\u0000-\u001F\u007F]/g, " ");
  return withoutControl.trim();
}

function countUrls(text) {
  const matches = text.match(/https?:\/\/|www\./gi);
  return matches ? matches.length : 0;
}

export async function onRequestGet(context) {
  const db = context.env?.DB;
  if (!db) {
    return jsonResponse({ configured: false, comments: [] }, 200);
  }

  const url = new URL(context.request.url);
  const slug = normalizeSlug(url.searchParams.get("slug"));
  if (!slug) {
    return jsonResponse({ error: "Invalid post slug." }, 400);
  }

  try {
    const { results } = await db
      .prepare(
        "SELECT id, author_name, body, created_at FROM comments WHERE post_slug = ? AND approved = 1 ORDER BY created_at DESC, id DESC LIMIT ?"
      )
      .bind(slug, MAX_COMMENTS_RETURNED)
      .all();

    return jsonResponse({
      configured: true,
      comments: results || [],
    });
  } catch (err) {
    return jsonResponse({ error: "Failed to load comments." }, 500);
  }
}

export async function onRequestPost(context) {
  const db = context.env?.DB;
  if (!db) {
    return jsonResponse(
      { error: "Comments storage is not configured yet.", configured: false },
      503
    );
  }

  let payload;
  try {
    payload = await context.request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON payload." }, 400);
  }

  if (!payload || typeof payload !== "object") {
    return jsonResponse({ error: "Invalid request payload." }, 400);
  }

  if (typeof payload.website === "string" && payload.website.trim().length > 0) {
    return jsonResponse({ ok: true, pending: false }, 201);
  }

  if (
    typeof payload.loadedAt === "number" &&
    Number.isFinite(payload.loadedAt) &&
    Date.now() - payload.loadedAt < MIN_SUBMIT_DELAY_MS
  ) {
    return jsonResponse(
      { error: "Please take a moment before submitting your comment." },
      400
    );
  }

  const slug = normalizeSlug(payload.slug);
  if (!slug) {
    return jsonResponse({ error: "Invalid post slug." }, 400);
  }

  const authorName = sanitizeText(payload.name, { multiline: false });
  if (authorName.length < 1 || authorName.length > MAX_NAME_LEN) {
    return jsonResponse(
      { error: `Name must be between 1 and ${MAX_NAME_LEN} characters.` },
      400
    );
  }

  const body = sanitizeText(payload.body, { multiline: true });
  if (body.length < MIN_BODY_LEN || body.length > MAX_BODY_LEN) {
    return jsonResponse(
      { error: `Comment must be between ${MIN_BODY_LEN} and ${MAX_BODY_LEN} characters.` },
      400
    );
  }

  if (countUrls(body) > MAX_URLS_ALLOWED) {
    return jsonResponse(
      { error: `Please include at most ${MAX_URLS_ALLOWED} links per comment.` },
      400
    );
  }

  try {
    const duplicate = await db
      .prepare(
        "SELECT id FROM comments WHERE post_slug = ? AND body = ? AND created_at > datetime('now', '-1 hour') LIMIT 1"
      )
      .bind(slug, body)
      .first();

    if (duplicate) {
      return jsonResponse({ error: "This comment was already posted recently." }, 409);
    }

    const approved = context.env.REQUIRE_MODERATION === "true" ? 0 : 1;
    const insertRes = await db
      .prepare(
        "INSERT INTO comments (post_slug, author_name, body, approved) VALUES (?, ?, ?, ?)"
      )
      .bind(slug, authorName, body, approved)
      .run();

    const insertedId = insertRes?.meta?.last_row_id;
    let saved = null;
    if (insertedId) {
      saved = await db
        .prepare(
          "SELECT id, author_name, body, created_at FROM comments WHERE id = ?"
        )
        .bind(insertedId)
        .first();
    }

    if (!saved) {
      saved = {
        id: insertedId || Date.now(),
        author_name: authorName,
        body,
        created_at: new Date().toISOString(),
      };
    }

    return jsonResponse(
      {
        ok: true,
        pending: approved === 0,
        comment: approved === 1 ? saved : null,
      },
      201
    );
  } catch (err) {
    return jsonResponse({ error: "Failed to save comment." }, 500);
  }
}
