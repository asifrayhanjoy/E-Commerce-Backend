import dotenv from "dotenv";
import * as fs from "node:fs";
import * as path from "node:path";

const findWorkspaceRoot = (startPath: string): string => {
  const parentPath = path.dirname(startPath);
  if (fs.existsSync(path.join(startPath, "nx.json")) || parentPath === startPath) {
    return startPath;
  }
  return findWorkspaceRoot(parentPath);
};
const workspaceRoot =
  process.env.BACKEND_WORKSPACE_ROOT || findWorkspaceRoot(process.cwd());
for (const relativePath of [
  "apps/E-Commerce-BG/product-service/.env",
  "apps/E-Commerce-BG/.env",
  ".env",
]) {
  const envPath = path.resolve(workspaceRoot, relativePath);
  if (fs.existsSync(envPath)) dotenv.config({ path: envPath });
}
