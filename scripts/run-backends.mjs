import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.resolve(scriptDirectory, "..");
const nxBin = path.join(
  workspaceRoot,
  "node_modules",
  ".bin",
  process.platform === "win32" ? "nx.cmd" : "nx"
);
const inheritedNodeOptions = process.env.NODE_OPTIONS || "";
const nodeOptions = inheritedNodeOptions
  .replace(/(^|\s)--inspect(?:-brk|-port)?(?:=\S+)?/g, " ")
  .trim();

const services = [
  {
    name: "gateway:8080",
    port: "8080",
    args: ["serve", "@e-commerce-bg/E-Commerce-BG"],
  },
  {
    name: "product:8181",
    port: "8181",
    args: ["serve", "@e-commerce-bg/product-service"],
  },
  {
    name: "order:8282",
    port: "8282",
    args: ["serve", "@e-commerce-bg/order-service"],
  },
  {
    name: "admin:8383",
    port: "8383",
    args: ["serve", "@e-commerce-bg/admin-service"],
  },
  {
    name: "chatting:8484",
    port: "8484",
    args: ["serve", "@e-commerce-bg/chatting-service"],
  },
  {
    name: "logger:8585",
    port: "8585",
    args: ["serve", "@e-commerce-bg/logger-service"],
  },
  {
    name: "recommendation:8686",
    port: "8686",
    args: ["serve", "@e-commerce-bg/recommendation-service"],
  },
];

const children = new Map();
let shutdownPromise;
let exitCode = 0;

const prefixOutput = (name, chunk, writer) => {
  const lines = chunk.toString().split(/\r?\n/);

  lines.forEach((line, index) => {
    if (!line && index === lines.length - 1) {
      return;
    }

    writer(`[${name}] ${line}\n`);
  });
};

const signalChild = (child, signal) => {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) {
    return;
  }

  try {
    if (process.platform !== "win32") {
      process.kill(-child.pid, signal);
    } else {
      child.kill(signal);
    }
  } catch (error) {
    if (error?.code !== "ESRCH") {
      console.error(`[runner] Could not send ${signal} to PID ${child.pid}:`, error);
    }
  }
};

const waitForExit = (child) => {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => child.once("exit", resolve));
};

const waitForChildrenOrTimeout = (activeChildren, milliseconds) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, milliseconds);
    Promise.all(activeChildren.map(waitForExit)).then(() => {
      clearTimeout(timer);
      resolve();
    });
  });

const shutdown = (requestedExitCode = 0) => {
  if (shutdownPromise) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    exitCode = Math.max(exitCode, requestedExitCode);
    const activeChildren = Array.from(children.values());
    activeChildren.forEach((child) => signalChild(child, "SIGINT"));
    await waitForChildrenOrTimeout(activeChildren, 4000);

    activeChildren.forEach((child) => signalChild(child, "SIGTERM"));
    await waitForChildrenOrTimeout(activeChildren, 1500);

    activeChildren.forEach((child) => signalChild(child, "SIGKILL"));
    process.exitCode = exitCode;
  })();

  return shutdownPromise;
};

process.on("SIGINT", () => void shutdown(0));
process.on("SIGTERM", () => void shutdown(0));

console.log(`[runner] Starting ${services.length} backend services from ${workspaceRoot}`);

for (const service of services) {
  const child = spawn(nxBin, service.args, {
    cwd: workspaceRoot,
    detached: process.platform !== "win32",
    env: {
      ...process.env,
      BACKEND_WORKSPACE_ROOT: workspaceRoot,
      NX_DAEMON: "false",
      NX_SKIP_NX_CACHE: "true",
      NODE_OPTIONS: nodeOptions,
      PORT: service.port,
      FORCE_COLOR: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  children.set(service.name, child);
  console.log(`[runner] Launching ${service.name}...`);

  child.stdout.on("data", (chunk) =>
    prefixOutput(service.name, chunk, process.stdout.write.bind(process.stdout))
  );
  child.stderr.on("data", (chunk) =>
    prefixOutput(service.name, chunk, process.stderr.write.bind(process.stderr))
  );

  child.on("spawn", () => {
    console.log(`[runner] ${service.name} started (PID ${child.pid})`);
    if (shutdownPromise) {
      signalChild(child, "SIGINT");
    }
  });

  child.on("error", (error) => {
    children.delete(service.name);
    exitCode = 1;
    console.error(`[${service.name}] failed to start: ${error.message}`);
    if (children.size === 0) {
      process.exitCode = exitCode;
    }
  });

  child.on("exit", (code, signal) => {
    children.delete(service.name);
    if (code !== 0) {
      exitCode = Math.max(exitCode, code || 1);
      if (!shutdownPromise) {
        console.error(
          `[${service.name}] exited with ${signal || `code ${code}`}. Other backends will keep running.`
        );
      }
    } else {
      console.log(`[runner] ${service.name} stopped.`);
    }

    if (children.size === 0 && !shutdownPromise) {
      process.exitCode = exitCode;
    }
  });
}
