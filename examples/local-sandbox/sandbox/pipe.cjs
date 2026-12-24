// Pipes this process's input and output to 127.0.0.1:<port> in the sandbox. The end of the input is passed on and the
// answer still comes back; when the server ends the connection, this process ends.
const socket = require("node:net").connect({ host: "127.0.0.1", port: Number(process.argv[1]), allowHalfOpen: true });
socket.on("error", () => process.exit(1));
socket.on("end", () => process.stdout.write("", () => process.exit(0)));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
