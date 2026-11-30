const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

function isAuthorized(request, env) {
  // If ADMIN_SECRET is set in Worker Variables/Secrets, enforce Bearer auth on POST routes
  if (!env.ADMIN_SECRET) return true;
  const authHeader = request.headers.get("Authorization") || "";
  return authHeader === `Bearer ${env.ADMIN_SECRET}`;
}

// Automatically switches to "2027-28" in Dec 2026 (prefiling) and advances every odd-year biennium
function getActiveBiennium(date = new Date()) {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth(); // 0-indexed (11 = December)

  // Odd year (e.g., 2027) -> 2027-28
  if (year % 2 === 1) {
    return `${year}-${String((year + 1) % 100).padStart(2, "0")}`;
  }
  // Even year in December (e.g., Dec 2026 prefiling) -> upcoming 2027-28 biennium
  if (month === 11) {
    const nextOdd = year + 1;
    return `${nextOdd}-${String((nextOdd + 1) % 100).padStart(2, "0")}`;
  }
  // Even year Jan-Nov (e.g., 2026) -> current 2025-26 biennium
  const prevOdd = year - 1;
  return `${prevOdd}-${String(year % 100).padStart(2, "0")}`;
}

async function syncBienniumDirectory(env, biennium) {
  const directories = [
    `https://lawfilesext.leg.wa.gov/biennium/${biennium}/Htm/Bills/House%20Bills/`,
    `https://lawfilesext.leg.wa.gov/biennium/${biennium}/Htm/Bills/Senate%20Bills/`,
    `https://lawfilesext.leg.wa.gov/biennium/${biennium}/Htm/Bills/House%20Passed%20Legislature/`,
    `https://lawfilesext.leg.wa.gov/biennium/${biennium}/Htm/Bills/Senate%20Passed%20Legislature/`,
    `https://lawfilesext.leg.wa.gov/biennium/${biennium}/Htm/Bills/House%20Resolutions/`,
    `https://lawfilesext.leg.wa.gov/biennium/${biennium}/Htm/Bills/Senate%20Resolutions/`,
  ];

  const allFiles = new Map();
  const regex = /href="([^"]+\.htm)"/gi;

  for (const dirUrl of directories) {
    const res = await fetch(dirUrl);
    if (!res.ok) continue;

    const html = await res.text();
    let match;

    while ((match = regex.exec(html)) !== null) {
      const fileHref = match[1];
      const fileName = fileHref.split("/").pop();
      const billNumMatch = fileName.match(/^(\d{4})/);

      if (billNumMatch) {
        const fullUrl = fileHref.startsWith("http")
          ? fileHref
          : fileHref.startsWith("/")
          ? `https://lawfilesext.leg.wa.gov${fileHref}`
          : `${dirUrl}${fileHref}`;

        allFiles.set(fullUrl, {
          billNumber: billNumMatch[1],
          url: fullUrl,
          biennium,
        });
      }
    }
  }

  const insertStmt = env.DB.prepare(
    "INSERT OR IGNORE INTO scrape_queue (bill_number, url, biennium, status) VALUES (?, ?, ?, 'pending')"
  );

  const batch = [];
  for (const bill of allFiles.values()) {
    batch.push(insertStmt.bind(bill.billNumber, bill.url, bill.biennium));
    if (batch.length === 50) {
      await env.DB.batch(batch);
      batch.length = 0;
    }
  }
  if (batch.length > 0) await env.DB.batch(batch);

  return allFiles.size;
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const defaultBiennium = getActiveBiennium();

    // --- 1.0 FULL-TEXT BILL SEARCH (Used by search.html) ---
    if (request.method === "GET" && url.pathname === "/search") {
      const query = (url.searchParams.get("q") || "").trim();
      const biennium = url.searchParams.get("biennium") || defaultBiennium;

      if (!query) return jsonResponse({ error: "Missing search query" }, 400);

      try {
        const ftsQuery = `"${query.replace(/"/g, '""')}"`;
        const sql = `
          SELECT 
            bill_number, 
            url, 
            snippet(bill_texts, 3, '[[HIGHLIGHT]]', '[[/HIGHLIGHT]]', '...', 32) AS match_snippet
          FROM bill_texts
          WHERE biennium = ? AND bill_texts MATCH ?
          ORDER BY rank
          LIMIT 100
        `;
        const { results } = await env.DB.prepare(sql).bind(biennium, ftsQuery).all();
        return jsonResponse(results);
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- 1.1 GET TRACKED SESSIONS ---
    if (request.method === "GET" && url.pathname === "/get-bienniums") {
      try {
        const { results } = await env.DB.prepare(
          "SELECT DISTINCT biennium FROM scrape_queue ORDER BY biennium DESC"
        ).all();
        let bienniums = results.map((r) => r.biennium).filter(Boolean);
        if (!bienniums.includes(defaultBiennium)) {
          bienniums.unshift(defaultBiennium);
        }
        return jsonResponse(bienniums);
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- 1.2 HISTORICAL / MANUAL AUTO-FEEDER ---
    if (request.method === "POST" && url.pathname === "/build-database") {
      if (!isAuthorized(request, env)) {
        return jsonResponse({ error: "Unauthorized" }, 401);
      }

      try {
        const body = await request.json().catch(() => ({}));
        const biennium = body.biennium || defaultBiennium;
        const totalFiles = await syncBienniumDirectory(env, biennium);
        return jsonResponse({ success: true, biennium, total_files_scanned: totalFiles });
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- 1.3 URL DIRECTORY (For identifying ghost phrases) ---
    if (request.method === "GET" && url.pathname === "/all-urls") {
      const biennium = url.searchParams.get("biennium") || defaultBiennium;
      try {
        const { results } = await env.DB.prepare(
          "SELECT bill_number, url FROM scrape_queue WHERE biennium = ? AND status = 'completed'"
        )
          .bind(biennium)
          .all();

        const map = {};
        results.forEach((r) => {
          if (!map[r.bill_number]) map[r.bill_number] = [];
          map[r.bill_number].push(r.url);
        });
        return jsonResponse(map);
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- 1.4 REPORT ENDPOINT ---
    if (request.method === "GET" && url.pathname === "/generate-report") {
      const query = (url.searchParams.get("q") || "").trim();
      const biennium = url.searchParams.get("biennium") || defaultBiennium;

      if (!query) return jsonResponse({ error: "Missing query" }, 400);

      try {
        const ftsQuery = `"${query.replace(/"/g, '""')}"`;
        const sql = `
          SELECT 
            bill_number, 
            url, 
            snippet(bill_texts, 3, '', '', '...', 40) AS match_snippet
          FROM bill_texts 
          WHERE biennium = ? AND bill_texts MATCH ? 
          ORDER BY rank 
          LIMIT 250
        `;
        const { results } = await env.DB.prepare(sql).bind(biennium, ftsQuery).all();
        return jsonResponse(results);
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- 1.5 PROXY ENDPOINT FOR BILL STATUS ---
    if (request.method === "GET" && url.pathname === "/get-bill-status") {
      const billNumber = url.searchParams.get("billNumber");
      const biennium = url.searchParams.get("biennium") || defaultBiennium;

      if (!billNumber) return jsonResponse({ error: "Missing bill number" }, 400);

      try {
        const cleanBillNum = billNumber.replace(/\D/g, "");
        const fetchWSL = async (op, body) => {
          const res = await fetch("https://wslwebservices.leg.wa.gov/LegislationService.asmx", {
            method: "POST",
            headers: {
              "Content-Type": "text/xml; charset=utf-8",
              SOAPAction: `http://WSLWebServices.leg.wa.gov/${op}`,
            },
            body: `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body>${body}</soap:Body></soap:Envelope>`,
          });
          return (await res.text()).replace(/<\?xml.*?\?>/i, "");
        };

        const calls = [
          {
            op: "GetLegislation",
            body: `<GetLegislation xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${biennium}</biennium><billNumber>${cleanBillNum}</billNumber></GetLegislation>`,
          },
          {
            op: "GetSponsors",
            body: `<GetSponsors xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${biennium}</biennium><billId>${cleanBillNum}</billId></GetSponsors>`,
          },
          {
            op: "GetCurrentStatus",
            body: `<GetCurrentStatus xmlns="http://WSLWebServices.leg.wa.gov/"><biennium>${biennium}</biennium><billNumber>${cleanBillNum}</billNumber></GetCurrentStatus>`,
          },
        ];

        const results = await Promise.all(calls.map((c) => fetchWSL(c.op, c.body)));
        const xml = `<Root>${results.join("")}</Root>`;

        const statusMatch = xml.match(/<[^>]*?HistoryLine[^>]*?>\s*([^<]+)\s*<\//i);
        const titleMatch = xml.match(/<[^>]*?ShortDescription[^>]*?>\s*([^<]+)\s*<\//i);

        const isoDates = [...xml.matchAll(/>\s*(\d{4}-\d{2}-\d{2})T/g)]
          .map((m) => m[1])
          .filter((date) => !date.startsWith("1901") && !date.startsWith("1900") && !date.startsWith("0001"));

        let introDate = "Unknown";
        let lastUpdated = "Unknown";
        if (isoDates.length > 0) {
          isoDates.sort();
          const formatIso = (isoStr) => {
            const parts = isoStr.split("-");
            return new Date(parts[0], parts[1] - 1, parts[2]).toLocaleDateString("en-US", {
              month: "short",
              day: "numeric",
              year: "numeric",
            });
          };
          introDate = formatIso(isoDates[0]);
          lastUpdated = formatIso(isoDates[isoDates.length - 1]);
        }

        let sponsor = "Unknown";
        const sponsorMatch = xml.match(/<Name>([^<]+)<\/Name>/i);
        if (sponsorMatch && sponsorMatch[1]) {
          sponsor = sponsorMatch[1].trim();
        }

        const status = statusMatch && statusMatch[1] ? statusMatch[1].trim() : "Status Unavailable";
        const title = titleMatch && titleMatch[1] ? titleMatch[1].trim() : "Title Unavailable";

        return jsonResponse({
          sponsor,
          status,
          short_desc: title,
          intro_date: introDate,
          last_updated: lastUpdated,
        });
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- 1.6 SAVED QUERIES ---
    if (url.pathname === "/saved-queries") {
      if (request.method === "GET") {
        try {
          const { results } = await env.DB.prepare(
            "SELECT query_text FROM saved_queries ORDER BY id DESC"
          ).all();
          return jsonResponse(results.map((r) => r.query_text));
        } catch (e) {
          return jsonResponse({ error: e.message }, 500);
        }
      }

      if (request.method === "POST") {
        if (!isAuthorized(request, env)) {
          return jsonResponse({ error: "Unauthorized" }, 401);
        }

        try {
          const { action, query } = await request.json();
          if (action === "save" && query) {
            await env.DB.prepare("INSERT OR IGNORE INTO saved_queries (query_text) VALUES (?)")
              .bind(query)
              .run();
          } else if (action === "clear") {
            await env.DB.prepare("DELETE FROM saved_queries").run();
          }
          return jsonResponse({ success: true });
        } catch (e) {
          return jsonResponse({ error: e.message }, 500);
        }
      }
    }

    // --- 1.7 DB STATS ENDPOINT ---
    if (request.method === "GET" && url.pathname === "/db-stats") {
      const biennium = url.searchParams.get("biennium") || defaultBiennium;
      try {
        const result = await env.DB.prepare(
          "SELECT COUNT(DISTINCT bill_number) as total FROM scrape_queue WHERE biennium = ? AND status = 'completed'"
        )
          .bind(biennium)
          .first();
        return jsonResponse({ total_bills: result?.total || 0 });
      } catch (e) {
        return jsonResponse({ error: e.message }, 500);
      }
    }

    // --- FALLBACK ---
    return new Response("LegiTile Scraper is online.", { headers: corsHeaders });
  },

  // --- 2. BACKGROUND CRON JOBS ---
  async scheduled(event, env, ctx) {
    // Daily 6:00 AM PST cron ("0 14 * * *"): Discover newly prefiled/introduced bills
    if (event.cron === "0 14 * * *") {
      const activeBiennium = getActiveBiennium();
      await syncBienniumDirectory(env, activeBiennium);
      return;
    }

    // Every 5 minutes cron ("*/5 * * * *"): Process up to 10 pending items using idx_scrape_queue_pending
    const { results: queueItems } = await env.DB.prepare(
      "SELECT id, bill_number, url, biennium, last_scraped FROM scrape_queue WHERE status = 'pending' LIMIT 10"
    ).all();

    if (!queueItems || queueItems.length === 0) return;

    for (const item of queueItems) {
      try {
        const response = await fetch(item.url);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const html = await response.text();
        let cleanText = html
          .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, "")
          .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, "")
          .replace(/<[^>]+>/g, " ")
          .replace(/\s+/g, " ")
          .replace(/[\u0000-\u0008\u000B-\u000C\u000E-\u001F\uFFFD]/g, "")
          .trim();

        if (cleanText.length > 900000) {
          const topChunk = cleanText.substring(0, 500000);
          const bottomChunk = cleanText.substring(cleanText.length - 400000);
          cleanText = topChunk + " ...[TEXT TRUNCATED FOR SIZE]... " + bottomChunk;
        }

        const statements = [];

        if (item.last_scraped) {
          statements.push(env.DB.prepare("DELETE FROM bill_texts WHERE url = ?").bind(item.url));
        }

        statements.push(
          env.DB.prepare(
            "INSERT INTO bill_texts (bill_number, biennium, url, full_text) VALUES (?, ?, ?, ?)"
          ).bind(item.bill_number, item.biennium, item.url, cleanText),
          env.DB.prepare(
            "UPDATE scrape_queue SET status = 'completed', last_scraped = CURRENT_TIMESTAMP WHERE id = ?"
          ).bind(item.id)
        );

        await env.DB.batch(statements);
      } catch (error) {
        await env.DB.prepare("UPDATE scrape_queue SET status = 'failed' WHERE id = ?")
          .bind(item.id)
          .run();
      }
    }
  },
};
