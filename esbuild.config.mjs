import esbuild from "esbuild";
import { builtinModules } from "module";
import { readFileSync } from "node:fs";

const prod = process.argv[2] === "production";
const license = readFileSync(new URL("./LICENSE", import.meta.url), "utf8").trim();

const ctx = await esbuild.context({
  entryPoints: ["src/main.ts"],
  bundle: true,
  external: ["obsidian", "electron", ...builtinModules],
  format: "cjs",
  target: "es2018",
  logLevel: "info",
  sourcemap: prod ? false : "inline",
  treeShaking: true,
  banner: { js: "/*!\n" + license + "\n*/" },
  outfile: "main.js",
});

if (prod) {
  await ctx.rebuild();
  process.exit(0);
} else {
  await ctx.watch();
}
