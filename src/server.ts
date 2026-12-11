import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { callCommodityApi, CommodityApiError } from "./client.js";

const symbolsParam = z
  .string()
  .describe(
    "Comma-separated commodity symbols, e.g. 'XAU,XAG,XPT,BRENTOIL-SPOT'. Precious metals use ISO 4217 codes (XAU gold, XAG silver, XPT platinum, XPD palladium); copper is XCU. See the list_symbols tool for valid values. " +
      "The response may include an 'unresolved' map keyed by the symbol you typed. Three cases: " +
      "(1) HTTP 200 with an entry carrying 'resolvedTo' — the symbol was not a catalogue code but had exactly one match (e.g. GOLD -> XAU, retired PL -> XPT), so its rate was returned under the 'resolvedTo' symbol in 'rates'; this is informational, not a failure. " +
      "(2) HTTP 206 — some symbols could not be returned; each entry has a message and, where available, 'did you mean' suggestions, while the valid rates are still in 'rates'. " +
      "(3) If none resolve, the error result carries the same 'unresolved' map."
  );

const dateParam = z.string().describe("Date in YYYY-MM-DD format.");

const quoteParam = z
  .string()
  .optional()
  .describe(
    "Target quote currency code (e.g. 'USD', 'EUR'). Premium/Plus plans only; omit to use each symbol's default currency."
  );

const includeParam = z
  .enum(["gram", "carat", "tola"])
  .optional()
  .describe(
    "Add a per-unit breakdown alongside the per-troy-ounce rate: 'gram' adds a per-gram rate, 'tola' adds a per-tola rate, 'carat' adds per-gram rates at each purity from 24k down to 8k. Omit for the ounce rate only."
  );

const metadataParam = z
  .boolean()
  .optional()
  .describe(
    "Whether to include the 'metadata' map (per-symbol unit and quote currency) in the response. Defaults to true. Set false to omit it and get a smaller payload."
  );

const INTRADAY_INTERVALS = [
  "1m",
  "5m",
  "10m",
  "15m",
  "30m",
  "45m",
  "1h",
  "2h",
  "4h",
  "8h",
  "12h",
  "1d",
] as const;

/** v3 only honours an explicit `metadata=false`; anything else is the default (true). */
function metadataFlag(metadata: boolean | undefined): string | undefined {
  return metadata === false ? "false" : undefined;
}

function textResult(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function errorResult(err: unknown) {
  if (err instanceof CommodityApiError) {
    return {
      isError: true,
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(
            {
              error: err.errorType,
              code: err.code,
              message: err.message,
              ...(err.unresolved ? { unresolved: err.unresolved } : {}),
              guidance: guidanceFor(err.code, err.errorType),
            },
            null,
            2
          ),
        },
      ],
    };
  }
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(
          { error: "UNEXPECTED_ERROR", message: (err as Error).message },
          null,
          2
        ),
      },
    ],
  };
}

function guidanceFor(code: number, errorType: string): string {
  switch (code) {
    case 400:
      return "The request was rejected as invalid. The message above names the parameter to fix (e.g. an unsupported intraday interval for this symbol, a startTime off the interval's marks, or a future date).";
    case 401:
      return "Check that COMMODITYPRICEAPI_KEY is set correctly in your MCP client config.";
    case 402:
      return "Your trial or subscription doesn't cover this request (e.g. get_intraday_rates needs the Advanced or Enterprise plan). Check your plan on the CommodityPriceAPI dashboard.";
    case 403:
      return "You've hit your API key's usage limit. Upgrade your plan or wait for the quota to reset.";
    case 404:
      if (errorType === "SYMBOL_NOT_FOUND") {
        return "None of the requested symbols are valid. Check the 'unresolved' map above for suggested symbols, or call list_symbols to see all valid commodity symbols.";
      }
      if (errorType === "DATA_NOT_FOUND") {
        return "The symbol is valid but has no data for the requested date, range or intraday window. Try another date or window.";
      }
      if (errorType === "USER_NOT_FOUND") {
        return "The API key in COMMODITYPRICEAPI_KEY is not valid. Copy it again from your CommodityPriceAPI dashboard.";
      }
      return "The requested resource was not found.";
    case 429:
      return "You're being rate limited. Wait a minute and try again.";
    default:
      return "CommodityPriceAPI returned an error outside the documented cases; treat the message above as authoritative.";
  }
}

// All tools are plain GET lookups against an external API: they change nothing.
const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export function createServer(): McpServer {
  const server = new McpServer({
    name: "commoditypriceapi-mcp",
    version: "1.3.2",
  });

  server.registerTool(
    "get_usage",
    {
      title: "Get API usage",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns the current plan, quota, and usage for the configured CommodityPriceAPI key.",
      inputSchema: {},
    },
    async () => {
      try {
        const data = await callCommodityApi("/usage");
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "list_symbols",
    {
      title: "List supported commodity symbols",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns all commodity symbols supported by CommodityPriceAPI, including category, default currency, and unit. Use this to look up a symbol before calling rate tools. Precious metals use ISO 4217 codes (XAU, XAG, XPT, XPD); copper is XCU. " +
        "Dated futures contracts (e.g. WTIOIL-FUT-DEC26, the December 2026 WTI contract) are listed as their own symbols with 'contract', 'deliveryMonth', 'expiresAt' and 'underlying' (the continuous parent such as WTIOIL-FUT); expired contracts are hidden unless includeExpired is set. Pass 'underlying' to list one parent's live months. A contract's latest price comes from get_latest_rates and its daily open/high/low/close (close = the exchange settlement) from get_historical_rates / get_time_series.",
      inputSchema: {
        underlying: z
          .string()
          .optional()
          .describe("Only the dated futures contracts of this continuous parent symbol, e.g. 'WTIOIL-FUT'."),
        contract: z
          .enum(["spot", "futures"])
          .optional()
          .describe("Only symbols of this contract kind."),
        includeExpired: z
          .boolean()
          .optional()
          .describe("Also list expired futures contracts (hidden by default)."),
      },
    },
    async ({ underlying, contract, includeExpired }) => {
      try {
        const data = await callCommodityApi("/symbols", {
          underlying,
          contract,
          includeExpired: includeExpired ? "true" : undefined,
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_latest_rates",
    {
      title: "Get latest commodity rates",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns the latest rates for one or more commodity symbols (e.g. gold, silver, crude oil). Rates may lag up to 10 minutes depending on plan. Use 'quote' to convert to a specific currency (Premium/Plus plans only). Common names with a single match (e.g. GOLD) are auto-resolved to the real symbol and flagged in 'unresolved' with 'resolvedTo'. Set 'metadata' to false to omit the per-symbol unit/quote map.",
      inputSchema: {
        symbols: symbolsParam,
        quote: quoteParam,
        metadata: metadataParam,
      },
    },
    async ({ symbols, quote, metadata }) => {
      try {
        const data = await callCommodityApi("/rates/latest", {
          symbols,
          quote,
          metadata: metadataFlag(metadata),
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_gold_price",
    {
      title: "Get latest gold (XAU) price",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Shortcut for the latest gold (XAU) rate, with bid/ask, without needing to pass a symbols list. Use 'include' to add a per-gram, per-tola, or per-carat breakdown. Set 'metadata' to false to omit the unit/quote map.",
      inputSchema: {
        quote: quoteParam,
        include: includeParam,
        metadata: metadataParam,
      },
    },
    async ({ quote, include, metadata }) => {
      try {
        const data = await callCommodityApi("/rates/latest/xau", {
          quote,
          include,
          metadata: metadataFlag(metadata),
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_silver_price",
    {
      title: "Get latest silver (XAG) price",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Shortcut for the latest silver (XAG) rate, with bid/ask, without needing to pass a symbols list. Use 'include' to add a per-gram, per-tola, or per-carat breakdown. Set 'metadata' to false to omit the unit/quote map.",
      inputSchema: {
        quote: quoteParam,
        include: includeParam,
        metadata: metadataParam,
      },
    },
    async ({ quote, include, metadata }) => {
      try {
        const data = await callCommodityApi("/rates/latest/xag", {
          quote,
          include,
          metadata: metadataFlag(metadata),
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_intraday_rates",
    {
      title: "Get intraday commodity rates",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns the rates of ONE commodity symbol through a single UTC day at a chosen interval (1m to 1d). Each point is the rate recorded at that exact mark (e.g. 14:05 = the rate observed at 14:05 UTC), not an OHLC bar; 'rates' is keyed by ISO 8601 UTC timestamp. " +
        "At most 100 points per call: if 'nextStartTime' in the result is not null, call again with startTime set to it to get the next page (from 15m upward a whole day fits in one call). Marks with no recorded rate are left out, so 'count' can be below 100. " +
        "Only symbols updated every second, minute or 10 minutes have intraday data (others return 400 BAD_REQUEST); symbols updated every 10 minutes accept only intervals that are multiples of 10 minutes (10m, 30m, 1h, 2h, 4h, 8h, 12h, 1d). " +
        "Rates are in the symbol's own currency (no quote conversion). Available on the Advanced and Enterprise plans only; other plans get 402.",
      inputSchema: {
        symbol: z
          .string()
          .describe(
            "Exactly one commodity symbol, e.g. 'XAU'. Common names with a single match (e.g. GOLD) are auto-resolved and flagged in 'unresolved' with 'resolvedTo'. See list_symbols for valid values."
          ),
        interval: z
          .enum(INTRADAY_INTERVALS)
          .describe("Spacing between points: 1m, 5m, 10m, 15m, 30m, 45m, 1h, 2h, 4h, 8h, 12h or 1d."),
        date: z
          .string()
          .describe(
            "The UTC day to read, in YYYY-MM-DD format. Cannot be in the future; for today, points stop at the current UTC minute."
          ),
        startTime: z
          .string()
          .optional()
          .describe(
            "First mark of the window as a 24-hour UTC time in HH:mm. Defaults to 00:00. Must fall on a mark of the interval (14:30 works for 5m or 30m but not 1h; for 1d only 00:00). Pass the previous result's 'nextStartTime' to page through the day."
          ),
        metadata: metadataParam,
      },
    },
    async ({ symbol, interval, date, startTime, metadata }) => {
      try {
        // The API names this param `symbols` (plural) even though it takes exactly one.
        const data = await callCommodityApi("/rates/intraday", {
          symbols: symbol,
          interval,
          date,
          startTime,
          metadata: metadataFlag(metadata),
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_historical_rates",
    {
      title: "Get historical commodity rates",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns open/high/low/close rates for one or more symbols on a specific past date (available back to 1990-01-01). If no rate exists for that exact date, the API returns the nearest available date.",
      inputSchema: {
        symbols: symbolsParam,
        date: dateParam,
      },
    },
    async ({ symbols, date }) => {
      try {
        const data = await callCommodityApi("/rates/historical", { symbols, date });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_time_series",
    {
      title: "Get commodity time series",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns daily historical rates for one or more symbols between two dates. The date range cannot exceed 1 year.",
      inputSchema: {
        symbols: symbolsParam,
        startDate: dateParam,
        endDate: dateParam,
      },
    },
    async ({ symbols, startDate, endDate }) => {
      try {
        const data = await callCommodityApi("/rates/time-series", {
          symbols,
          startDate,
          endDate,
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "get_fluctuation",
    {
      title: "Get commodity price fluctuation",
      annotations: READ_ONLY_ANNOTATIONS,
      description:
        "Returns how one or more commodity symbols changed between a start and end date: start rate, end rate, absolute change, and percent change.",
      inputSchema: {
        symbols: symbolsParam,
        startDate: dateParam,
        endDate: dateParam,
      },
    },
    async ({ symbols, startDate, endDate }) => {
      try {
        const data = await callCommodityApi("/rates/fluctuation", {
          symbols,
          startDate,
          endDate,
        });
        return textResult(data);
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return server;
}
