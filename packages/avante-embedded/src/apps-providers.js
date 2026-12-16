/* ---------------------------------------------------------------------------
   Connected-app providers — request shape, response shape and the preview a
   person reads before a write.

   One provider table serves all nine apps, so the agent loop sees one tool
   shape (`list`, `read`, `write`) and never a branch per app. Everything here
   is pure: a request description goes to the injected transport, and the
   transport's response comes back as data. No token is put in a URL, a body,
   a preview or a returned data object.
   --------------------------------------------------------------------------- */

const JSON_HEADERS = { "content-type": "application/json" };
const NOTION_VERSION = "2022-06-28";

const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
const CALENDAR = "https://www.googleapis.com/calendar/v3";
const DRIVE = "https://www.googleapis.com/drive/v3";
const SHEETS = "https://sheets.googleapis.com/v4/spreadsheets";
const GITHUB = "https://api.github.com";
const VERCEL = "https://api.vercel.com";
const SLACK = "https://slack.com/api";
const NOTION = "https://api.notion.com/v1";
const LINEAR = "https://api.linear.app/graphql";

const enc = encodeURIComponent;
const fail = (message) => ({ ok: false, error: { code: "invalid_args", message } });
const has = (value) => typeof value === "string" ? value.trim().length > 0 : value !== undefined && value !== null;
const text = (args, key) => (typeof args[key] === "string" ? args[key] : "");
const clean = (args, key) => text(args, key).trim();

function required(args, keys) {
  for (const key of keys) {
    if (!has(args[key])) return `missing ${key}`;
  }
  return "";
}

function repoParts(args) {
  const repo = clean(args, "repo");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return null;
  const [owner, name] = repo.split("/");
  return { owner, name, slug: `${owner}/${name}` };
}

function query(params) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") search.set(key, String(value));
  }
  const out = search.toString();
  return out ? `?${out}` : "";
}

function b64url(input) {
  const bytes = new TextEncoder().encode(String(input));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function plainBase64(input) {
  const bytes = new TextEncoder().encode(String(input));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(input) {
  const binary = atob(String(input || ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** A minimal RFC 822 reply body. Used by Gmail draft and send. */
function gmailRaw(args) {
  const headers = [
    `To: ${clean(args, "to")}`,
    `Subject: ${clean(args, "subject")}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
  ];
  if (clean(args, "inReplyTo")) headers.push(`In-Reply-To: ${clean(args, "inReplyTo")}`);
  if (clean(args, "references")) headers.push(`References: ${clean(args, "references")}`);
  return b64url(`${headers.join("\r\n")}\r\n\r\n${text(args, "body")}`);
}

function eventTime(value) {
  if (typeof value === "string") return { dateTime: value };
  if (value && typeof value === "object") return value;
  return undefined;
}

function eventBody(args) {
  const body = {};
  if (has(args.summary)) body.summary = text(args, "summary");
  if (has(args.description)) body.description = text(args, "description");
  if (has(args.location)) body.location = text(args, "location");
  if (eventTime(args.start)) body.start = eventTime(args.start);
  if (eventTime(args.end)) body.end = eventTime(args.end);
  if (Array.isArray(args.attendees)) body.attendees = args.attendees.map((email) => ({ email: String(email) }));
  return body;
}

/** Headers that authenticate one app. The token never goes in the URL. */
export function authHeaders(appId, token) {
  const headers = {};
  if (appId === "linear") headers.authorization = String(token);
  else headers.authorization = `Bearer ${token}`;
  if (appId === "github") {
    headers.accept = "application/vnd.github+json";
    headers["x-github-api-version"] = "2022-11-28";
  }
  if (appId === "notion") headers["notion-version"] = NOTION_VERSION;
  return headers;
}

/**
 * One tool call as one request description.
 * Returns `{ ok: true, request }` or `{ ok: false, error }`.
 */
export function buildRequest(appId, toolId, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  let request = null;
  let missing = "";

  if (appId === "gmail") {
    if (toolId === "list_threads") {
      request = { method: "GET", url: `${GMAIL}/threads${query({ q: clean(a, "query"), maxResults: a.maxResults })}`, responseType: "json" };
    } else if (toolId === "read_thread") {
      missing = required(a, ["id"]);
      if (!missing) request = { method: "GET", url: `${GMAIL}/threads/${enc(clean(a, "id"))}?format=full`, responseType: "json" };
    } else if (toolId === "create_draft" || toolId === "send_message") {
      missing = required(a, ["threadId", "to", "subject", "body"]);
      if (!missing) {
        const raw = gmailRaw(a);
        request = toolId === "create_draft"
          ? { method: "POST", url: `${GMAIL}/drafts`, headers: JSON_HEADERS, body: { message: { raw, threadId: clean(a, "threadId") } }, responseType: "json" }
          : { method: "POST", url: `${GMAIL}/threads/${enc(clean(a, "threadId"))}/send`, headers: JSON_HEADERS, body: { raw }, responseType: "json" };
      }
    }
  } else if (appId === "googlecalendar") {
    const calendar = enc(clean(a, "calendarId") || "primary");
    if (toolId === "list_events") {
      missing = required(a, ["timeMin", "timeMax"]);
      if (!missing) request = { method: "GET", url: `${CALENDAR}/calendars/${calendar}/events${query({ timeMin: clean(a, "timeMin"), timeMax: clean(a, "timeMax"), singleEvents: "true", orderBy: "startTime", maxResults: a.maxResults })}`, responseType: "json" };
    } else if (toolId === "read_event") {
      missing = required(a, ["eventId"]);
      if (!missing) request = { method: "GET", url: `${CALENDAR}/calendars/${calendar}/events/${enc(clean(a, "eventId"))}`, responseType: "json" };
    } else if (toolId === "create_event") {
      missing = required(a, ["summary", "start", "end"]);
      if (!missing) request = { method: "POST", url: `${CALENDAR}/calendars/${calendar}/events`, headers: JSON_HEADERS, body: eventBody(a), responseType: "json" };
    } else if (toolId === "update_event") {
      missing = required(a, ["eventId"]);
      if (!missing) request = { method: "PATCH", url: `${CALENDAR}/calendars/${calendar}/events/${enc(clean(a, "eventId"))}`, headers: JSON_HEADERS, body: eventBody(a), responseType: "json" };
    } else if (toolId === "delete_event") {
      missing = required(a, ["eventId"]);
      if (!missing) request = { method: "DELETE", url: `${CALENDAR}/calendars/${calendar}/events/${enc(clean(a, "eventId"))}`, responseType: "json" };
    }
  } else if (appId === "googledrive") {
    if (toolId === "list_files") {
      request = { method: "GET", url: `${DRIVE}/files${query({ q: clean(a, "query"), pageSize: a.pageSize || 50, fields: "files(id,name,mimeType,modifiedTime,size,parents)" })}`, responseType: "json" };
    } else if (toolId === "search_files") {
      missing = required(a, ["query"]);
      if (!missing) request = { method: "GET", url: `${DRIVE}/files${query({ q: clean(a, "query"), pageSize: a.pageSize || 50, fields: "files(id,name,mimeType,modifiedTime,size,parents)" })}`, responseType: "json" };
    } else if (toolId === "read_file") {
      missing = required(a, ["id"]);
      if (!missing) {
        const native = clean(a, "mimeType").startsWith("application/vnd.google-apps.");
        const pdf = /pdf/i.test(clean(a, "mimeType"));
        request = native
          ? { method: "GET", url: `${DRIVE}/files/${enc(clean(a, "id"))}/export?mimeType=text/plain`, responseType: "text" }
          : { method: "GET", url: `${DRIVE}/files/${enc(clean(a, "id"))}?alt=media`, responseType: pdf ? "binary" : "text" };
      }
    } else if (toolId === "download_file") {
      missing = required(a, ["id"]);
      if (!missing) request = { method: "GET", url: `${DRIVE}/files/${enc(clean(a, "id"))}?alt=media`, responseType: "binary" };
    }
  } else if (appId === "googlesheets") {
    const sheet = enc(clean(a, "spreadsheetId"));
    if (toolId === "list_sheets") {
      missing = required(a, ["spreadsheetId"]);
      if (!missing) request = { method: "GET", url: `${SHEETS}/${sheet}?fields=properties.title,sheets.properties`, responseType: "json" };
    } else if (toolId === "read_range") {
      missing = required(a, ["spreadsheetId", "range"]);
      if (!missing) request = { method: "GET", url: `${SHEETS}/${sheet}/values/${enc(clean(a, "range"))}`, responseType: "json" };
    } else if (toolId === "append_rows" || toolId === "write_cells") {
      missing = required(a, ["spreadsheetId", "range"]);
      if (!missing && !Array.isArray(a.values)) missing = "missing values array";
      if (!missing) {
        request = toolId === "append_rows"
          ? { method: "POST", url: `${SHEETS}/${sheet}/values/${enc(clean(a, "range"))}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`, headers: JSON_HEADERS, body: { values: a.values }, responseType: "json" }
          : { method: "PUT", url: `${SHEETS}/${sheet}/values/${enc(clean(a, "range"))}?valueInputOption=USER_ENTERED`, headers: JSON_HEADERS, body: { values: a.values }, responseType: "json" };
      }
    }
  } else if (appId === "github") {
    const repo = repoParts(a);
    if (!repo) missing = "missing or invalid repo (owner/name)";
    const base = repo ? `${GITHUB}/repos/${repo.owner}/${repo.name}` : "";
    if (!missing) {
      if (toolId === "list_issues") {
        request = { method: "GET", url: `${base}/issues${query({ state: clean(a, "state") || "open", per_page: a.limit || 30 })}`, responseType: "json" };
      } else if (toolId === "read_issue") {
        missing = required(a, ["number"]);
        if (!missing) request = { method: "GET", url: `${base}/issues/${enc(String(a.number))}`, responseType: "json" };
      } else if (toolId === "list_pulls") {
        request = { method: "GET", url: `${base}/pulls${query({ state: clean(a, "state") || "open", per_page: a.limit || 30 })}`, responseType: "json" };
      } else if (toolId === "read_pull") {
        missing = required(a, ["number"]);
        if (!missing) request = { method: "GET", url: `${base}/pulls/${enc(String(a.number))}`, responseType: "json" };
      } else if (toolId === "list_runs") {
        request = { method: "GET", url: `${base}/actions/runs${query({ per_page: a.limit || 20 })}`, responseType: "json" };
      } else if (toolId === "read_run") {
        missing = required(a, ["runId"]);
        if (!missing) request = { method: "GET", url: `${base}/actions/runs/${enc(String(a.runId))}`, responseType: "json" };
      } else if (toolId === "read_run_logs") {
        missing = required(a, ["runId"]);
        if (!missing) request = { method: "GET", url: `${base}/actions/runs/${enc(String(a.runId))}/logs`, responseType: "text" };
      } else if (toolId === "dispatch_workflow") {
        missing = required(a, ["workflowId", "ref"]);
        if (!missing) request = { method: "POST", url: `${base}/actions/workflows/${enc(String(a.workflowId))}/dispatches`, headers: JSON_HEADERS, body: { ref: clean(a, "ref"), ...(a.inputs ? { inputs: a.inputs } : {}) }, responseType: "json" };
      } else if (toolId === "push_file") {
        missing = required(a, ["path", "content", "message", "branch"]);
        if (!missing) request = { method: "PUT", url: `${base}/contents/${String(clean(a, "path")).split("/").map(enc).join("/")}`, headers: JSON_HEADERS, body: { message: clean(a, "message"), content: plainBase64(a.content), branch: clean(a, "branch"), ...(has(a, "sha") ? { sha: clean(a, "sha") } : {}) }, responseType: "json" };
      } else if (toolId === "merge_pull") {
        missing = required(a, ["number"]);
        if (!missing) request = { method: "PUT", url: `${base}/pulls/${enc(String(a.number))}/merge`, headers: JSON_HEADERS, body: { merge_method: clean(a, "method") || "merge", ...(has(a, "title") ? { commit_title: clean(a, "title") } : {}) }, responseType: "json" };
      }
    }
  } else if (appId === "vercel") {
    const team = has(a, "teamId") ? { teamId: clean(a, "teamId") } : {};
    if (toolId === "list_projects") {
      request = { method: "GET", url: `${VERCEL}/v10/projects${query({ ...team, limit: a.limit || 50 })}`, responseType: "json" };
    } else if (toolId === "list_deployments") {
      request = { method: "GET", url: `${VERCEL}/v6/deployments${query({ ...team, projectId: clean(a, "projectId"), limit: a.limit || 20 })}`, responseType: "json" };
    } else if (toolId === "read_deployment") {
      missing = required(a, ["id"]);
      if (!missing) request = { method: "GET", url: `${VERCEL}/v13/deployments/${enc(clean(a, "id"))}${query(team)}`, responseType: "json" };
    } else if (toolId === "read_deployment_logs") {
      missing = required(a, ["id"]);
      if (!missing) request = { method: "GET", url: `${VERCEL}/v3/deployments/${enc(clean(a, "id"))}/events${query({ ...team, builds: "1", limit: a.limit || 200 })}`, responseType: "json" };
    }
  } else if (appId === "slack") {
    if (toolId === "list_channels") {
      request = { method: "GET", url: `${SLACK}/conversations.list${query({ types: "public_channel,private_channel", limit: a.limit || 100 })}`, responseType: "json" };
    } else if (toolId === "read_channel") {
      missing = required(a, ["channel"]);
      if (!missing) request = { method: "GET", url: `${SLACK}/conversations.history${query({ channel: clean(a, "channel"), limit: a.limit || 50 })}`, responseType: "json" };
    } else if (toolId === "read_thread") {
      missing = required(a, ["channel", "ts"]);
      if (!missing) request = { method: "GET", url: `${SLACK}/conversations.replies${query({ channel: clean(a, "channel"), ts: clean(a, "ts"), limit: a.limit || 50 })}`, responseType: "json" };
    } else if (toolId === "post_message") {
      missing = required(a, ["channel", "text"]);
      if (!missing) request = { method: "POST", url: `${SLACK}/chat.postMessage`, headers: JSON_HEADERS, body: { channel: clean(a, "channel"), text: text(a, "text"), ...(has(a, "threadTs") ? { thread_ts: clean(a, "threadTs") } : {}) }, responseType: "json" };
    }
  } else if (appId === "notion") {
    if (toolId === "search_pages") {
      request = { method: "POST", url: `${NOTION}/search`, headers: JSON_HEADERS, body: { ...(has(a, "query") ? { query: text(a, "query") } : {}), filter: { property: "object", value: "page" }, page_size: Math.min(100, Number(a.limit) || 20) }, responseType: "json" };
    } else if (toolId === "read_page") {
      missing = required(a, ["pageId"]);
      if (!missing) request = { method: "GET", url: `${NOTION}/blocks/${enc(clean(a, "pageId"))}/children?page_size=100`, responseType: "json" };
    } else if (toolId === "append_blocks") {
      missing = required(a, ["pageId"]);
      if (!missing && !Array.isArray(a.blocks)) missing = "missing blocks array";
      if (!missing) request = { method: "PATCH", url: `${NOTION}/blocks/${enc(clean(a, "pageId"))}/children`, headers: JSON_HEADERS, body: { children: a.blocks }, responseType: "json" };
    }
  } else if (appId === "linear") {
    const request_json = (queryText, variables = {}) => ({ method: "POST", url: LINEAR, headers: JSON_HEADERS, body: { query: queryText, variables }, responseType: "json" });
    if (toolId === "list_issues") {
      request = request_json("query Issues($first: Int, $after: String) { issues(first: $first, after: $after) { nodes { id identifier title description state { name } team { key } url } pageInfo { hasNextPage endCursor } } }", { first: Math.min(100, Number(a.limit) || 50), ...(has(a, "after") ? { after: clean(a, "after") } : {}) });
    } else if (toolId === "read_issue") {
      missing = required(a, ["id"]);
      if (!missing) request = request_json("query Issue($id: String!) { issue(id: $id) { id identifier title description state { name } team { key } url comments { nodes { id body user { name } } } } }", { id: clean(a, "id") });
    } else if (toolId === "create_issue") {
      missing = required(a, ["teamId", "title"]);
      if (!missing) request = request_json("mutation CreateIssue($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { id identifier title url } } }", { input: { teamId: clean(a, "teamId"), title: clean(a, "title"), ...(has(a, "description") ? { description: text(a, "description") } : {}) } });
    } else if (toolId === "update_issue") {
      missing = required(a, ["id"]);
      if (!missing) {
        const input = {};
        if (has(a, "title")) input.title = text(a, "title");
        if (has(a, "description")) input.description = text(a, "description");
        if (has(a, "stateId")) input.stateId = clean(a, "stateId");
        if (!Object.keys(input).length) missing = "missing a field to update (title, description or stateId)";
        if (!missing) request = request_json("mutation UpdateIssue($id: String!, $input: IssueUpdateInput!) { issueUpdate(id: $id, input: $input) { success issue { id identifier title url } } }", { id: clean(a, "id"), input });
      }
    }
  }

  if (!request) return fail(missing || `no tool ${toolId} for ${appId}`);
  return { ok: true, request };
}

/** What a person reads before saying yes: exactly the outward content. */
export function writePreview(appId, toolId, args = {}) {
  const a = args && typeof args === "object" ? args : {};
  if (appId === "gmail" && (toolId === "create_draft" || toolId === "send_message")) {
    const lines = [
      `${toolId === "create_draft" ? "Draft" : "Send"} in Gmail thread ${clean(a, "threadId")}`,
      `To: ${clean(a, "to")}`,
      `Subject: ${clean(a, "subject")}`,
    ];
    if (has(a, "inReplyTo")) lines.push(`In-Reply-To: ${clean(a, "inReplyTo")}`);
    lines.push("", text(a, "body"));
    return { summary: `${toolId === "create_draft" ? "Draft reply" : "Send reply"} to ${clean(a, "to")} in thread ${clean(a, "threadId")}`, payload: lines.join("\n") };
  }
  if (appId === "googlecalendar") {
    const calendar = clean(a, "calendarId") || "primary";
    if (toolId === "create_event" || toolId === "update_event") {
      const body = eventBody(a);
      return { summary: `${toolId === "create_event" ? "Create" : "Update"} event in ${calendar}: ${body.summary || "(no title)"}`, payload: JSON.stringify({ calendarId: calendar, ...(has(a, "eventId") ? { eventId: clean(a, "eventId") } : {}), event: body }, null, 2) };
    }
    if (toolId === "delete_event") return { summary: `Delete event ${clean(a, "eventId")} in ${calendar}`, payload: JSON.stringify({ calendarId: calendar, eventId: clean(a, "eventId") }, null, 2) };
  }
  if (appId === "googlesheets") {
    return {
      summary: `${toolId === "append_rows" ? "Append rows to" : "Write cells in"} ${clean(a, "spreadsheetId")}!${clean(a, "range")}`,
      payload: JSON.stringify({ spreadsheetId: clean(a, "spreadsheetId"), range: clean(a, "range"), values: a.values ?? [] }, null, 2),
    };
  }
  if (appId === "github") {
    const repo = clean(a, "repo");
    if (toolId === "dispatch_workflow") return { summary: `Dispatch workflow ${clean(a, "workflowId")} on ${repo}@${clean(a, "ref")}`, payload: JSON.stringify({ repo, workflowId: clean(a, "workflowId"), ref: clean(a, "ref"), inputs: a.inputs ?? {} }, null, 2) };
    if (toolId === "push_file") return { summary: `Push ${clean(a, "path")} to ${repo}@${clean(a, "branch")}`, payload: [`Repo: ${repo}`, `Branch: ${clean(a, "branch")}`, `Path: ${clean(a, "path")}`, `Message: ${clean(a, "message")}`, "", text(a, "content")].join("\n") };
    if (toolId === "merge_pull") return { summary: `Merge pull request #${clean(a, "number")} in ${repo}`, payload: JSON.stringify({ repo, number: a.number, method: clean(a, "method") || "merge", title: clean(a, "title") || "" }, null, 2) };
  }
  if (appId === "slack" && toolId === "post_message") {
    return { summary: `Post to Slack ${clean(a, "channel")}${has(a, "threadTs") ? ` thread ${clean(a, "threadTs")}` : ""}`, payload: [`Channel: ${clean(a, "channel")}`, ...(has(a, "threadTs") ? [`Thread: ${clean(a, "threadTs")}`] : []), "", text(a, "text")].join("\n") };
  }
  if (appId === "notion" && toolId === "append_blocks") {
    return { summary: `Append ${Array.isArray(a.blocks) ? a.blocks.length : 0} block(s) to Notion page ${clean(a, "pageId")}`, payload: JSON.stringify(a.blocks ?? [], null, 2) };
  }
  if (appId === "linear") {
    if (toolId === "create_issue") return { summary: `Create Linear issue in team ${clean(a, "teamId")}: ${clean(a, "title")}`, payload: [`Team: ${clean(a, "teamId")}`, `Title: ${clean(a, "title")}`, ...(has(a, "description") ? ["", text(a, "description")] : [])].join("\n") };
    if (toolId === "update_issue") return { summary: `Update Linear issue ${clean(a, "id")}`, payload: JSON.stringify({ id: clean(a, "id"), title: has(a, "title") ? text(a, "title") : undefined, description: has(a, "description") ? text(a, "description") : undefined, stateId: has(a, "stateId") ? clean(a, "stateId") : undefined }, null, 2) };
  }
  return { summary: `${appId} ${toolId}`, payload: JSON.stringify(a, null, 2) };
}

const payloadOf = (response) => {
  if (response && response.json !== undefined) return response.json;
  if (response && typeof response.text === "string") {
    try { return JSON.parse(response.text); } catch { return response.text; }
  }
  return {};
};

const apiError = (appId, json) => {
  if (json && typeof json === "object") {
    if (json.ok === false && json.error) return `${appId}: ${String(json.error)}`;
    if (Array.isArray(json.errors) && json.errors.length) return json.errors.map((entry) => entry?.message || String(entry)).join("; ");
    if (json.error && typeof json.error === "object" && json.error.message) return `${appId}: ${json.error.message}`;
    if (json.error && typeof json.error === "string") return `${appId}: ${json.error}`;
    if (json.message && !json.id && !json.object) return `${appId}: ${json.message}`;
  }
  return "";
};

/** Decode a PDF's text well enough for a text reply. Real PDFs are compressed. */
async function extractPdfText(response) {
  if (typeof response?.text === "string" && response.contentType !== "application/pdf") return response.text;
  let bytes;
  if (typeof response?.base64 === "string" && response.base64) bytes = decodeBase64(response.base64);
  else if (typeof response?.text === "string") bytes = new TextEncoder().encode(response.text);
  else return "";
  const latin = new TextDecoder("latin1").decode(bytes);
  let source = latin;
  const chunks = [];
  const streamRe = /stream\r?\n?([\s\S]*?)endstream/g;
  let match;
  let sawStream = false;
  while ((match = streamRe.exec(latin))) {
    sawStream = true;
    let raw = match[1];
    if (typeof DecompressionStream !== "undefined") {
      try {
        const data = new Uint8Array([...raw].map((ch) => ch.charCodeAt(0) & 0xff));
        const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate"));
        raw = await new Response(stream).text();
      } catch {
        /* not a deflate stream: try the bytes as text */
      }
    }
    chunks.push(raw);
  }
  if (sawStream && chunks.length) source = chunks.join("\n");
  const out = [];
  const stringRe = /\(((?:\\.|[^\\()])*)\)/g;
  for (const line of source.split(/\r?\n/)) {
    let m;
    while ((m = stringRe.exec(line))) {
      const decoded = m[1]
        .replace(/\\n/g, "\n")
        .replace(/\\r/g, "\r")
        .replace(/\\t/g, "\t")
        .replace(/\\\(/g, "(")
        .replace(/\\\)/g, ")")
        .replace(/\\\\/g, "\\");
      if (decoded.trim()) out.push(decoded);
    }
  }
  if (!out.length) return "";
  return out.join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Turn one transport response into typed data. HTTP status and rate limits are
 * handled by the caller; this is the app's own response shape.
 */
export async function normalizeResponse(appId, toolId, response, args = {}) {
  const json = payloadOf(response);
  const apiMessage = apiError(appId, json);
  if (apiMessage) return { ok: false, error: { code: "api_error", message: apiMessage } };
  const j = json && typeof json === "object" ? json : {};

  if (appId === "gmail") {
    if (toolId === "list_threads") return { ok: true, data: { threads: Array.isArray(j.threads) ? j.threads : [], resultSizeEstimate: j.resultSizeEstimate ?? 0, query: clean(args, "query") } };
    if (toolId === "read_thread") return { ok: true, data: { id: j.id ?? clean(args, "id"), messages: Array.isArray(j.messages) ? j.messages : [], snippet: j.snippet ?? "" } };
    if (toolId === "create_draft") return { ok: true, data: { draft: j, threadId: clean(args, "threadId"), to: clean(args, "to"), subject: clean(args, "subject") } };
    if (toolId === "send_message") return { ok: true, data: { sent: true, threadId: clean(args, "threadId"), to: clean(args, "to"), response: j } };
  }
  if (appId === "googlecalendar") {
    if (toolId === "list_events") return { ok: true, data: { events: Array.isArray(j.items) ? j.items : [], timeMin: clean(args, "timeMin"), timeMax: clean(args, "timeMax") } };
    if (toolId === "read_event") return { ok: true, data: { event: j, eventId: clean(args, "eventId") } };
    if (toolId === "delete_event") return { ok: true, data: { deleted: true, eventId: clean(args, "eventId") } };
    return { ok: true, data: { event: j, eventId: j.id ?? clean(args, "eventId") ?? "" } };
  }
  if (appId === "googledrive") {
    if (toolId === "list_files" || toolId === "search_files") return { ok: true, data: { files: Array.isArray(j.files) ? j.files : [], query: clean(args, "query") } };
    if (toolId === "read_file") {
      const mime = clean(args, "mimeType") || response?.contentType || "";
      const isPdf = /pdf/i.test(mime);
      const value = isPdf ? await extractPdfText(response) : (typeof response?.text === "string" ? response.text : (typeof j.text === "string" ? j.text : ""));
      return { ok: true, data: { id: clean(args, "id"), mimeType: mime || (isPdf ? "application/pdf" : "text/plain"), text: value } };
    }
    if (toolId === "download_file") {
      return { ok: true, data: { id: clean(args, "id"), name: clean(args, "name") || clean(args, "id"), mimeType: response?.contentType || "", base64: typeof response?.base64 === "string" ? response.base64 : "" } };
    }
  }
  if (appId === "googlesheets") {
    if (toolId === "list_sheets") return { ok: true, data: { title: j.properties?.title ?? "", sheets: Array.isArray(j.sheets) ? j.sheets.map((s) => s.properties ?? s) : [] } };
    if (toolId === "read_range") return { ok: true, data: { range: j.range ?? clean(args, "range"), values: Array.isArray(j.values) ? j.values : [] } };
    if (toolId === "write_cells") return { ok: true, data: { updatedRange: j.updatedRange ?? clean(args, "range"), updatedCells: j.updatedCells ?? 0, response: j } };
    if (toolId === "append_rows") return { ok: true, data: { updatedRange: j.updates?.updatedRange ?? clean(args, "range"), updatedRows: j.updates?.updatedRows ?? 0, response: j } };
  }
  if (appId === "github") {
    if (toolId === "list_issues" || toolId === "list_pulls") return { ok: true, data: { items: Array.isArray(j) ? j : [], repo: clean(args, "repo") } };
    if (toolId === "read_issue" || toolId === "read_pull") return { ok: true, data: { item: j, number: args.number } };
    if (toolId === "list_runs") return { ok: true, data: { runs: Array.isArray(j.workflow_runs) ? j.workflow_runs : [], repo: clean(args, "repo") } };
    if (toolId === "read_run") return { ok: true, data: { run: j, runId: args.runId } };
    if (toolId === "read_run_logs") return { ok: true, data: { runId: args.runId, log: typeof response?.text === "string" ? response.text : (typeof j === "string" ? j : "") } };
    return { ok: true, data: { response: j, repo: clean(args, "repo") } };
  }
  if (appId === "vercel") {
    if (toolId === "list_projects") return { ok: true, data: { projects: Array.isArray(j.projects) ? j.projects : [] } };
    if (toolId === "list_deployments") return { ok: true, data: { deployments: Array.isArray(j.deployments) ? j.deployments : [] } };
    if (toolId === "read_deployment") return { ok: true, data: { deployment: j, id: clean(args, "id") } };
    if (toolId === "read_deployment_logs") return { ok: true, data: { id: clean(args, "id"), events: Array.isArray(j) ? j : (Array.isArray(j.events) ? j.events : []), response: j } };
  }
  if (appId === "slack") {
    if (toolId === "list_channels") return { ok: true, data: { channels: Array.isArray(j.channels) ? j.channels : [] } };
    if (toolId === "read_channel") return { ok: true, data: { channel: clean(args, "channel"), messages: Array.isArray(j.messages) ? j.messages : [] } };
    if (toolId === "read_thread") return { ok: true, data: { channel: clean(args, "channel"), ts: clean(args, "ts"), messages: Array.isArray(j.messages) ? j.messages : [] } };
    if (toolId === "post_message") return { ok: true, data: { posted: true, channel: j.channel ?? clean(args, "channel"), ts: j.ts ?? "", threadTs: clean(args, "threadTs") || undefined } };
  }
  if (appId === "notion") {
    if (toolId === "search_pages") return { ok: true, data: { pages: Array.isArray(j.results) ? j.results : [] } };
    if (toolId === "read_page") return { ok: true, data: { pageId: clean(args, "pageId"), blocks: Array.isArray(j.results) ? j.results : [] } };
    if (toolId === "append_blocks") return { ok: true, data: { pageId: clean(args, "pageId"), appended: Array.isArray(j.results) ? j.results.length : 0, response: j } };
  }
  if (appId === "linear") {
    if (json && typeof json === "object" && Array.isArray(json.errors) && json.errors.length) return { ok: false, error: { code: "api_error", message: apiError(appId, json) } };
    const data = j.data && typeof j.data === "object" ? j.data : {};
    if (toolId === "list_issues") return { ok: true, data: { issues: Array.isArray(data.issues?.nodes) ? data.issues.nodes : [], pageInfo: data.issues?.pageInfo ?? {} } };
    if (toolId === "read_issue") return { ok: true, data: { issue: data.issue ?? null } };
    if (toolId === "create_issue") return { ok: true, data: { issue: data.issueCreate?.issue ?? null, success: data.issueCreate?.success !== false } };
    if (toolId === "update_issue") return { ok: true, data: { issue: data.issueUpdate?.issue ?? null, success: data.issueUpdate?.success !== false } };
  }
  return { ok: true, data: j };
}
