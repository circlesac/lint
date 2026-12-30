import { execSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { defineCommand } from "citty";
import { runWorkersProbe } from "./probe.js";

/**
 * Deterministic structure checks for Circles repositories.
 *
 * Every check states the requirement it enforces. A repository that is a Cloudflare Workers API
 * (`cloudflare.config.ts` for a `cf` project, or a Wrangler configuration in a project not yet migrated)
 * gets the full Workers set plus the behavioral probe; other repositories get the generic set. The command prints one line per check and exits 1 when any check fails, so
 * `bun run test` and the harness can gate on it.
 */

export interface CheckResult {
	name: string;
	ok: boolean;
	detail?: string;
}

type Check = (root: string) => CheckResult;
type CheckGroup = (root: string) => CheckResult | CheckResult[];

const readText = (root: string, rel: string): string | undefined => {
	const path = join(root, rel);
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
};

const stripComments = (text: string): string =>
	text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

const readJson = (
	root: string,
	rel: string,
): Record<string, unknown> | undefined => {
	const text = readText(root, rel);
	if (!text) return undefined;
	try {
		return JSON.parse(text) as Record<string, unknown>;
	} catch {
		return undefined;
	}
};

const listDirs = (path: string): string[] =>
	existsSync(path)
		? readdirSync(path).filter((entry) =>
				statSync(join(path, entry)).isDirectory(),
			)
		: [];

const listFiles = (
	path: string,
	filter: (name: string) => boolean,
): string[] =>
	existsSync(path)
		? readdirSync(path).filter(
				(entry) => statSync(join(path, entry)).isFile() && filter(entry),
			)
		: [];

const trackedFiles = (root: string): string[] => {
	try {
		return execSync("git ls-files", {
			cwd: root,
			encoding: "utf8",
			stdio: "pipe",
		})
			.split("\n")
			.filter(Boolean);
	} catch {
		return [];
	}
};

const result = (name: string, ok: boolean, detail?: string): CheckResult =>
	detail === undefined ? { name, ok } : { name, ok, detail };

const wranglerConfigs = ["wrangler.jsonc", "wrangler.json", "wrangler.toml"];

/** A `cf` project (Circles decision record 0013): `cloudflare.config.ts` at the repository root. */
export function isCfProject(root: string): boolean {
	return existsSync(join(root, "cloudflare.config.ts"));
}

export function isWorkersProject(root: string): boolean {
	return (
		isCfProject(root) || wranglerConfigs.some((f) => existsSync(join(root, f)))
	);
}

const scriptsOf = (root: string): Record<string, string> =>
	(readJson(root, "package.json")?.scripts ?? {}) as Record<string, string>;

const dependenciesOf = (root: string): Record<string, string> => {
	const pkg = readJson(root, "package.json");
	return {
		...((pkg?.dependencies ?? {}) as Record<string, string>),
		...((pkg?.devDependencies ?? {}) as Record<string, string>),
	};
};

const controllerSource = (root: string, dir: string): string =>
	stripComments(readText(root, `src/controllers/${dir}/index.ts`) ?? "");

export const genericChecks: Check[] = [
	(root) =>
		result("package.json exists", existsSync(join(root, "package.json"))),
	(root) => {
		const bun =
			existsSync(join(root, "bun.lock")) || existsSync(join(root, "bun.lockb"));
		const others = ["package-lock.json", "yarn.lock", "pnpm-lock.yaml"].filter(
			(f) => existsSync(join(root, f)),
		);
		return result(
			"Bun lockfile committed, no other package manager lockfile",
			bun && others.length === 0,
			others.length
				? `found ${others.join(", ")}`
				: bun
					? undefined
					: "bun.lock missing",
		);
	},
	(root) => {
		const neutralized = Object.entries(scriptsOf(root)).filter(
			([, cmd]) => /\|\|\s*true\b/.test(cmd) || /--no-config-lookup/.test(cmd),
		);
		return result(
			"No neutralized gate in scripts",
			neutralized.length === 0,
			neutralized.map(([k]) => k).join(", ") || undefined,
		);
	},
	(root) => {
		const latest = Object.entries(dependenciesOf(root)).filter(
			([, v]) => v === "latest" || v === "*",
		);
		return result(
			"No dependency on the latest tag or a wildcard",
			latest.length === 0,
			latest.map(([k]) => k).join(", ") || undefined,
		);
	},
	(root) => {
		const pinned = Object.entries(dependenciesOf(root)).filter(([, v]) =>
			/^\d/.test(v),
		);
		return result(
			"No exact version pins (use the package manager's default range)",
			pinned.length === 0,
			pinned.map(([k, v]) => `${k}@${v}`).join(", ") || undefined,
		);
	},
	(root) => {
		const missing = ["lint", "format", "check", "test"].filter(
			(s) => !scriptsOf(root)[s],
		);
		return result(
			"Scripts lint, format, check, test exist",
			missing.length === 0,
			missing.length ? `missing ${missing.join(", ")}` : undefined,
		);
	},
	(root) => {
		const test = scriptsOf(root).test ?? "";
		const ok = /\blint\b/.test(test) && /\bcheck\b/.test(test);
		return result(
			"test script runs lint and check before the runner",
			ok,
			ok ? undefined : `test: ${test || "(none)"}`,
		);
	},
	(root) => {
		const stray = trackedFiles(root).filter((f) => f === "index.ts");
		return result(
			"No scaffold leftover at the repository root",
			stray.length === 0,
			stray.join(", ") || undefined,
		);
	},
	(root) => {
		const biome = ["biome.json", "biome.jsonc"].find((f) =>
			existsSync(join(root, f)),
		);
		if (!biome)
			return result(
				"No repository Biome config (the shared configuration applies)",
				true,
			);
		const weakened = /noExplicitAny"?\s*:\s*"?(off|warn)/.test(
			readText(root, biome) ?? "",
		);
		return result(
			"Repository Biome config does not weaken noExplicitAny",
			!weakened,
			weakened ? biome : undefined,
		);
	},
];

/** Build and upload commands that must name a stage mode (Cloudflare policy). */
const cfUploadCommand =
	/(?:^|[^\w-])cf(?:@\S*)?\s+(?:-\S+\s+(?:[^-\s]\S*\s+)?)*(?:deploy|build|previews\s+deploy|workers\s+versions\s+create|workers\s+triggers\s+deploy)\b[^&|;\n]*/g;
const namesStageMode = /(?:--mode[\s=]+|-m\s+)["']?(?:dev|prod)(?:["'\s)]|$)/;

const commandSources = (root: string): { file: string; text: string }[] => {
	const files = trackedFiles(root).filter((f) =>
		/(^|\/)[^/]+\.(sh|ya?ml)$|^(scripts|bin)\//.test(f),
	);
	const sources = files.map((file) => ({
		file,
		text: (readText(root, file) ?? "")
			.split("\n")
			.map((line) => line.replace(/(^|\s)#.*/, "$1"))
			.join("\n")
			.replace(/\\\n/g, " "),
	}));
	return [
		...Object.entries(scriptsOf(root)).map(([name, text]) => ({
			file: `package.json#${name}`,
			text,
		})),
		...sources,
	];
};

const cfChecks: Check[] = [
	(root) => {
		const stale = wranglerConfigs.filter((f) => existsSync(join(root, f)));
		return result(
			"cloudflare.config.ts is the only project configuration (no Wrangler file left after cf migrate)",
			stale.length === 0,
			stale.length ? `found ${stale.join(", ")}` : undefined,
		);
	},
	(root) => {
		const pkg = readJson(root, "package.json");
		const esm = pkg?.type === "module";
		const cf = "cf" in dependenciesOf(root);
		return result(
			'package.json is "type": "module" and depends on cf',
			esm && cf,
			[esm ? "" : "type is not module", cf ? "" : "cf not in dependencies"]
				.filter(Boolean)
				.join(", ") || undefined,
		);
	},
	(root) =>
		result(
			"types script is `cf workers types --mode development`",
			scriptsOf(root).types === "cf workers types --mode development",
			scriptsOf(root).types,
		),
	(root) =>
		result(
			"accountId is a literal account ID in cloudflare.config.ts",
			/accountId:\s*["'][0-9a-f]{32}["']/.test(
				stripComments(readText(root, "cloudflare.config.ts") ?? ""),
			),
		),
	(root) => {
		if (existsSync(join(root, "wrangler.config.ts")))
			return result(
				"Bundler: vite.config.ts registers the Cloudflare Vite plugin, or wrangler.config.ts keeps the Wrangler bundler",
				true,
			);
		const vite = listFiles(root, (f) =>
			/^vite\.config\.(ts|mts|js|mjs)$/.test(f),
		)[0];
		const text = stripComments(vite ? (readText(root, vite) ?? "") : "");
		const ok =
			/cloudflare\s*\(/.test(text) &&
			"@cloudflare/vite-plugin" in dependenciesOf(root);
		return result(
			"Bundler: vite.config.ts registers the Cloudflare Vite plugin, or wrangler.config.ts keeps the Wrangler bundler",
			ok,
			ok
				? undefined
				: vite
					? `${vite} does not register cloudflare()`
					: "no vite.config.ts",
		);
	},
	(root) => {
		const unnamed = commandSources(root).flatMap(({ file, text }) =>
			[...text.matchAll(cfUploadCommand)]
				.map((m) => m[0])
				.filter((cmd) => !namesStageMode.test(cmd) && !/\$/.test(cmd))
				.map((cmd) => `${file}: ${cmd.trim()}`),
		);
		return result(
			"Every cf build and upload command names --mode dev or prod",
			unnamed.length === 0,
			unnamed.join("\n") || undefined,
		);
	},
	(root) => {
		const ignored = (readText(root, ".gitignore") ?? "")
			.split("\n")
			.some((line) => /^\/?\.cloudflare\/?$/.test(line.trim()));
		const committed = trackedFiles(root).some((f) =>
			f.startsWith(".cloudflare/"),
		);
		return result(
			".cloudflare/ is gitignored and not committed",
			ignored && !committed,
			!ignored ? "not in .gitignore" : committed ? "tracked by git" : undefined,
		);
	},
];

const wranglerChecks: Check[] = [
	(root) => {
		const jsonc = existsSync(join(root, "wrangler.jsonc"));
		const others = ["wrangler.toml", "wrangler.json"].filter((f) =>
			existsSync(join(root, f)),
		);
		return result(
			"wrangler.jsonc is the only Wrangler config",
			jsonc && others.length === 0,
			others.length
				? `found ${others.join(", ")}`
				: jsonc
					? undefined
					: "missing",
		);
	},
	(root) =>
		result(
			"types script is `wrangler types`",
			scriptsOf(root).types === "wrangler types",
			scriptsOf(root).types,
		),
	(root) => {
		const ignored = /worker-configuration\.d\.ts/.test(
			readText(root, ".gitignore") ?? "",
		);
		const committed = trackedFiles(root).includes("worker-configuration.d.ts");
		return result(
			"worker-configuration.d.ts is gitignored and not committed",
			ignored && !committed,
			!ignored ? "not in .gitignore" : committed ? "tracked by git" : undefined,
		);
	},
];

const runnerConfigText = (root: string) => {
	const config = listFiles(root, (f) =>
		/^vitest\.config\.(ts|mts|js|mjs)$/.test(f),
	)[0];
	return {
		config,
		text: stripComments(config ? (readText(root, config) ?? "") : ""),
	};
};

export const workersChecks: CheckGroup[] = [
	(root) => (isCfProject(root) ? cfChecks : wranglerChecks).map((c) => c(root)),
	(root) => {
		const missing = ["types", "typecheck", "dev", "deploy"].filter(
			(s) => !scriptsOf(root)[s],
		);
		return result(
			"Scripts types, typecheck, dev, deploy exist",
			missing.length === 0,
			missing.length ? `missing ${missing.join(", ")}` : undefined,
		);
	},
	(root) =>
		result(
			"No published Workers type package (generated types supersede it)",
			!("@cloudflare/workers-types" in dependenciesOf(root)),
		),
	(root) =>
		result("src/index.ts exists", existsSync(join(root, "src/index.ts"))),
	(root) => {
		const dirs = listDirs(join(root, "src/controllers"));
		const bad = dirs.filter(
			(d) =>
				!existsSync(join(root, "src/controllers", d, "index.ts")) ||
				!existsSync(join(root, "src/controllers", d, "schemas.ts")),
		);
		return result(
			"Controller directories under src/controllers/<category>/ with index.ts and schemas.ts",
			dirs.length > 0 && bad.length === 0,
			dirs.length === 0
				? "no controller directories"
				: bad.length
					? `incomplete: ${bad.join(", ")}`
					: undefined,
		);
	},
	(root) =>
		result(
			"src/controllers/index.ts re-exports controllers",
			existsSync(join(root, "src/controllers/index.ts")),
		),
	(root) => {
		const dirs = listDirs(join(root, "src/controllers"));
		const missing = dirs.filter((d) => {
			const text = controllerSource(root, d);
			const route = /static\s+(readonly\s+)?route\s*=\s*createRoute\s*\(/.test(
				text,
			);
			const handle =
				/static\s+(readonly\s+)?handle\s*(:[^=]*)?=\s*(async\s*)?\(/.test(text);
			return !(route && handle);
		});
		return result(
			"Each controller declares routes as classes with static route = createRoute(...) and a static handle function",
			dirs.length > 0 && missing.length === 0,
			missing.join(", ") || undefined,
		);
	},
	(root) => {
		const dirs = listDirs(join(root, "src/controllers"));
		const missing = dirs.filter(
			(d) =>
				!/method:\s*["'](get|post|put|patch|delete)["']/.test(
					controllerSource(root, d),
				),
		);
		return result(
			"Route method and path are declared in the controller",
			dirs.length > 0 && missing.length === 0,
			missing.join(", ") || undefined,
		);
	},
	(root) => {
		const dirs = listDirs(join(root, "src/controllers"));
		const offenders = dirs.filter((d) =>
			/c\.req\.(json|param|query)\(\)|\)\s+as\s+[A-Z]/.test(
				controllerSource(root, d),
			),
		);
		return result(
			"Handlers read validated inputs only (no raw c.req.json/param/query, no casts)",
			offenders.length === 0,
			offenders.join(", ") || undefined,
		);
	},
	(root) => {
		const dirs = listDirs(join(root, "src/controllers"));
		const offenders = dirs.filter((d) =>
			/z\.object\(/.test(controllerSource(root, d)),
		);
		return result(
			"Schemas live in schemas.ts, not in the controller",
			offenders.length === 0,
			offenders.join(", ") || undefined,
		);
	},
	(root) => {
		const entry = stripComments(readText(root, "src/index.ts") ?? "");
		return result(
			"src/index.ts serves /openapi.json and /docs",
			/\/openapi\.json/.test(entry) && /["']\/docs["']/.test(entry),
		);
	},
	(root) =>
		result(
			"tests/*.test.ts exist",
			listFiles(join(root, "tests"), (f) => /\.test\.ts$/.test(f)).length > 0,
		),
	(root) => {
		const helper = stripComments(
			readText(root, "tests/helpers/request.ts") ?? "",
		);
		const ok =
			/hc</.test(helper) &&
			/from\s+["']cloudflare:test["']/.test(helper) &&
			/createExecutionContext\(\)/.test(helper) &&
			/app\.fetch\(/.test(helper);
		return result(
			"tests/helpers/request.ts builds the app-typed client over app.fetch with an execution context from cloudflare:test",
			ok,
			helper ? undefined : "missing",
		);
	},
	(root) => {
		const tests = listFiles(join(root, "tests"), (f) => /\.test\.ts$/.test(f));
		const bypass = tests.filter((f) =>
			/app\.request\(|app\.fetch\(/.test(
				stripComments(readText(root, `tests/${f}`) ?? ""),
			),
		);
		return result(
			"Tests call the API through the typed client, not app.request",
			bypass.length === 0,
			bypass.join(", ") || undefined,
		);
	},
	(root) => {
		const { config, text } = runnerConfigText(root);
		const node = /environment\s*:\s*["']node["']/.test(text);
		if (isCfProject(root)) {
			const ok =
				/cloudflareTest\s*\(\s*\{[^}]*\bconfig\s*:\s*true/.test(text) && !node;
			return result(
				"Test runner config loads cloudflare.config.ts with cloudflareTest({ config: true }) (no node environment)",
				ok,
				config ? undefined : "no vitest config",
			);
		}
		const ok =
			/wrangler/.test(text) &&
			/(cloudflareTest|cloudflarePool|defineWorkersConfig)\s*\(/.test(text) &&
			!node;
		return result(
			"Test runner config points the Workers test integration at wrangler.jsonc (no node environment)",
			ok,
			config ? undefined : "no vitest config",
		);
	},
	(root) => {
		const readme = readText(root, "README.md") ?? "";
		return result(
			"README links /docs and has a Tooling section",
			/\/docs/.test(readme) && /tooling/i.test(readme),
		);
	},
];

export function runChecks(
	root: string,
	options: { probe?: boolean } = {},
): CheckResult[] {
	const workers = isWorkersProject(root);
	const checks: CheckGroup[] = workers
		? [...genericChecks, ...workersChecks]
		: genericChecks;
	const results = checks.flatMap((check) => check(root));
	if (workers && options.probe !== false)
		results.push(...runWorkersProbe(root));
	return results;
}

export const checkCommand = defineCommand({
	meta: {
		name: "check",
		description:
			"Deterministic structure checks and a behavioral probe for Circles repositories (Workers API set when cloudflare.config.ts or a Wrangler config is present)",
	},
	args: {
		cwd: {
			type: "string",
			description: "Repository root (default: current directory)",
		},
		json: { type: "boolean", description: "Print results as JSON" },
		probe: {
			type: "boolean",
			default: true,
			description:
				"Run the behavioral probe for Workers APIs (use --no-probe for text checks only)",
		},
	},
	run({ args }) {
		const root = resolve(args.cwd ?? process.cwd());
		const results = runChecks(root, { probe: args.probe !== false });
		const failed = results.filter((r) => !r.ok);
		if (args.json) {
			console.info(
				JSON.stringify(
					{ root, workers: isWorkersProject(root), results },
					null,
					2,
				),
			);
		} else {
			console.info(
				`🔎 circlesac check (${isWorkersProject(root) ? "Workers API" : "generic"}) in ${root}`,
			);
			for (const r of results)
				console.info(
					`${r.ok ? "✅" : "❌"} ${r.name}${r.detail ? ` — ${r.detail.split("\n").length > 1 ? `\n${r.detail}` : r.detail}` : ""}`,
				);
			console.info(
				failed.length === 0
					? `✓ ${results.length} checks passed`
					: `✗ ${failed.length} of ${results.length} checks failed`,
			);
		}
		if (failed.length > 0) process.exitCode = 1;
	},
});
