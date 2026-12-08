import "./config/env";
import "./job/product-crone-job";
import { startDomainEventProcessor } from "../../src/utils/domainEvents";
import {
  productDomainEventHandlers,
  productEventPrisma,
} from "./utils/domainEventHandlers";
import app from "./app";

const port = Number(process.env.PORT) || 8181;

const server = app.listen(port, () => {
  console.log(`Listening at http://localhost:${port}/api`);
  startDomainEventProcessor(productEventPrisma, productDomainEventHandlers);
});
server.on("error", console.error);
