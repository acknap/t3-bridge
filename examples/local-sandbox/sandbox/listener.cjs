// The main process of a sandbox: it listens on 127.0.0.1:<port> in the container and pipes each connection to the
// relay's Unix socket, so the provider reaches T3's two tools and `t3-bridge call` at an ordinary loopback URL.
const net = require("node:net");
const [port, path] = process.argv.slice(1);
net.createServer({ allowHalfOpen: true }, client => {
  const relay = net.connect({ path, allowHalfOpen: true });
  const end = () => { client.destroy(); relay.destroy(); };
  client.on("error", end);
  relay.on("error", end);
  client.pipe(relay);
  relay.pipe(client);
}).listen(Number(port), "127.0.0.1");
