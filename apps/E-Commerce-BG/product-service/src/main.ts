import "./config/env";
import "./job/product-crone-job";
import app from "./app";

const port = Number(process.env.PORT) || 8181;

const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
});
server.on("error", console.error);
