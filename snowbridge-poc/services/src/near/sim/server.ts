import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { describeError } from "../../common/errors";
import { consoleLogger, type Logger } from "../../common/log";
import type { OneClickSim } from "./engine";
import { SimRejection } from "./prices";

const MAX_BODY_BYTES = 16_384;

export type SimServer = { url: string; sim: OneClickSim; close: () => Promise<void> };

export type SimServerOptions = { host?: string; port?: number; tickMs?: number; log?: Logger };

// 1Click's paths under /v0, plus /sim/* for what only a simulator can do: say a deposit arrived, change the fill, list swaps.
export async function startSimServer(sim: OneClickSim, options: SimServerOptions = {}): Promise<SimServer> {
  const log = options.log ?? consoleLogger;
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    handle(sim, request, response).catch((error: unknown) => {
      if (error instanceof SimRejection) {
        // Like 1Click: format errors carry `error` and `statusCode`, business errors a correlation id.
        const tracing = error.extra.statusCode === undefined ? { correlationId: randomUUID() } : {};
        return send(response, error.status, { message: error.message, ...error.extra, ...tracing, timestamp: new Date().toISOString(), path });
      }
      log.error("sim: request failed", { path, error: describeError(error) });
      send(response, 500, { message: "internal error", timestamp: new Date().toISOString(), path });
    });
  });
  await new Promise<void>((resolve) => server.listen(options.port ?? 0, options.host ?? "127.0.0.1", resolve));
  const { address, port } = server.address() as AddressInfo;

  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    sim
      .tick()
      .catch((error: unknown) => log.error("sim: tick failed", { error: describeError(error) }))
      .finally(() => (ticking = false));
  }, options.tickMs ?? 250);

  return {
    url: `http://${address}:${port}`,
    sim,
    close: async () => {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function handle(sim: OneClickSim, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  const route = `${request.method} ${url.pathname.replace(/\/+$/, "")}`;
  switch (route) {
    case "GET /v0/tokens":
      return send(response, 200, sim.tokens());
    case "POST /v0/quote":
      return send(response, 201, await sim.quote(await readJson(request)));
    case "GET /v0/status": {
      const depositAddress = url.searchParams.get("depositAddress");
      if (!depositAddress) throw new SimRejection(400, "depositAddress should not be empty", { error: "Bad Request", statusCode: 400 });
      return send(response, 200, sim.status(depositAddress));
    }
    case "POST /v0/deposit/submit":
      return send(response, 200, sim.submitDeposit(await readJson(request)));
    case "POST /v0/generate-intent":
      return send(response, 201, sim.generateIntent(await readJson(request)));
    case "POST /v0/submit-intent":
      return send(response, 201, await sim.submitIntent(await readJson(request)));
    case "GET /sim/balance": {
      // The simulator's stand-in for intents.near's mt_balance_of.
      const account = url.searchParams.get("account");
      const token = url.searchParams.get("token");
      if (!account || !token) throw new SimRejection(400, "account and token are required");
      return send(response, 200, { account, token, balance: sim.balance(account, token).toString() });
    }
    case "POST /sim/deposit": {
      const { depositAddress, amount, txHash } = (await readJson(request)) as Record<string, unknown>;
      if (typeof depositAddress !== "string" || typeof amount !== "string" || !/^\d+$/.test(amount)) {
        throw new SimRejection(400, "body must be {depositAddress, amount (base units), txHash?}");
      }
      return send(response, 200, sim.deposit(depositAddress, BigInt(amount), typeof txHash === "string" ? txHash : undefined));
    }
    case "POST /sim/fill": {
      const { bps } = (await readJson(request)) as Record<string, unknown>;
      sim.setFill(Number(bps));
      return send(response, 200, { fillBps: Number(bps) });
    }
    case "GET /sim/swaps":
      return send(response, 200, sim.list());
    case "GET /sim/key":
      return send(response, 200, { publicKey: sim.quoteKey });
    default:
      throw new SimRejection(404, `Cannot ${request.method} ${url.pathname}`, { error: "Not Found", statusCode: 404 });
  }
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of request) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new SimRejection(413, "body too large");
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new SimRejection(400, "body is not JSON");
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body, (_key, value) => (typeof value === "bigint" ? value.toString() : value)));
}
