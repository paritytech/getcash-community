// The relay chain and parachain nodes bind their RPC to localhost only; this forwards each given port from the container's
// own addresses to localhost, so that `docker run -p <port>:<port>` reaches them. Usage: node expose.mjs <port>...
import net from "node:net";
import os from "node:os";

const ports = process.argv.slice(2).map(Number);
const addresses = Object.values(os.networkInterfaces())
  .flat()
  .filter((a) => a.family === "IPv4" && !a.internal)
  .map((a) => a.address);

function forward(client, port) {
  const node = net.connect(port, "127.0.0.1");
  const close = () => {
    client.destroy();
    node.destroy();
  };
  client.on("error", close).on("close", close);
  node.on("error", close).on("close", close);
  client.pipe(node).pipe(client);
}

for (const address of addresses) {
  for (const port of ports) {
    net
      .createServer((client) => forward(client, port))
      .on("error", (error) => console.error(`expose ${address}:${port}: ${error.message}`))
      .listen(port, address);
  }
}
