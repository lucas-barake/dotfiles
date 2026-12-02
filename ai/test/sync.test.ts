import { describe, expect, it } from "@effect/vitest"
import { Effect, FileSystem, Layer, Path } from "effect"
import { stripFrontmatter, transformAgent } from "../src/transform.ts"
import {
  deepMerge,
  defaultHome,
  loadProjectSettings,
  run,
  scanModels,
  syncConfig,
  splitInstructions,
  syncAntigravity,
  syncCursorWorkspace,
  syncProject,
  syncTarget
} from "../src/main.ts"

const sampleAgent = `---
name: test-agent
description: A test agent for verification.
tools: Read, Glob, Grep
model: haiku
---

You are a test agent.
`

const sampleSkill = `---
name: test-skill
description: Test skill for .context/plans verification.
model: claude-sonnet-4-20250514
context: fork
---

# Test Skill

Write output to \`./.context/plans/output.md\`.
`

const makeMemoryFs = (
  files: Record<string, string>,
  dirs: ReadonlyArray<string> = [],
  failingWrites: ReadonlySet<string> = new Set(),
  initialLinks: Record<string, string> = {}
) => {
  const dirSet = new Set(dirs)
  const links = new Map(Object.entries(initialLinks))
  const written = new Map<string, string>()
  const removed = new Set<string>()
  const hasImplicitEntry = (path: string) => {
    const prefix = path.endsWith("/") ? path : path + "/"
    for (const key of [...Object.keys(files), ...written.keys()]) {
      if (!removed.has(key) && key.startsWith(prefix)) return true
    }
    return false
  }
  const layer = FileSystem.layerNoop({
    readFileString: (path: string) => {
      const content = written.get(path) ?? files[path]
      if (content === undefined) return Effect.die(`Unexpected read: ${path}`)
      return Effect.succeed(content)
    },
    writeFileString: (path: string, data: string) => {
      if (failingWrites.has(path)) return Effect.die(`Expected write failure: ${path}`)
      written.set(path, data)
      removed.delete(path)
      return Effect.void
    },
    copyFile: (fromPath: string, toPath: string) => {
      const content = written.get(fromPath) ?? files[fromPath]
      if (content === undefined) return Effect.die(`Unexpected copy: ${fromPath}`)
      written.set(toPath, content)
      removed.delete(toPath)
      return Effect.void
    },
    exists: (path: string) => {
      if (links.has(path)) return Effect.succeed(true)
      const exists = ((path in files) || written.has(path) || dirSet.has(path) || hasImplicitEntry(path)) && !removed.has(path)
      return Effect.succeed(exists)
    },
    readDirectory: (path: string) => {
      const prefix = path.endsWith("/") ? path : path + "/"
      const entries = new Set<string>()
      for (const key of [...Object.keys(files), ...written.keys()]) {
        if (!removed.has(key) && key.startsWith(prefix)) {
          entries.add(key.slice(prefix.length).split("/")[0])
        }
      }
      return Effect.succeed([...entries])
    },
    makeDirectory: (path: string) => {
      dirSet.add(path)
      return Effect.void
    },
    remove: (path: string) => {
      removed.add(path)
      written.delete(path)
      links.delete(path)
      return Effect.void
    },
    readLink: (path: string) => {
      const target = links.get(path)
      return target === undefined ? Effect.fail(new Error(`not a link: ${path}`) as any) : Effect.succeed(target)
    },
    symlink: (target: string, path: string) => {
      links.set(path, target)
      removed.delete(path)
      return Effect.void
    }
  })
  return { layer, written, removed, links }
}

describe("transformAgent", () => {
  it("preserves all fields for claude", () => {
    const result = transformAgent(sampleAgent, "claude")
    expect(result).toContain("name: test-agent")
    expect(result).toContain("model: haiku")
    expect(result).toContain("tools: Read, Glob, Grep")
    expect(result).toContain("You are a test agent.")
  })

  it("converts to opencode format", () => {
    const result = transformAgent(sampleAgent, "opencode")
    expect(result).not.toMatch(/^name:/m)
    expect(result).not.toMatch(/^model:/m)
    expect(result).toContain("mode: subagent")
    expect(result).toContain("write: false")
    expect(result).toContain("edit: false")
    expect(result).toContain("bash: false")
    expect(result).toContain("You are a test agent.")
  })

  it("does not deny tools that are allowed", () => {
    const agentWithAllTools = `---
name: full
description: Has all tools.
tools: Read, Glob, Grep, Bash, Edit, Write
model: opus
---

Body.
`
    const result = transformAgent(agentWithAllTools, "opencode")
    expect(result).not.toContain("write: false")
    expect(result).not.toContain("edit: false")
    expect(result).not.toContain("bash: false")
  })

  it("keeps claude-style fields for kimi but drops model", () => {
    const result = transformAgent(sampleAgent, "kimi")
    expect(result).toContain("name: test-agent")
    expect(result).toContain("description: A test agent for verification.")
    expect(result).toContain("tools: Read, Glob, Grep")
    expect(result).not.toMatch(/^model:/m)
    expect(result).toContain("You are a test agent.")
  })

  it("converts to cursor subagent frontmatter", () => {
    const result = transformAgent(sampleAgent, "cursor", { haiku: "bedrock-haiku" })
    expect(result).toContain("name: test-agent")
    expect(result).toContain('description: "A test agent for verification."')
    expect(result).toContain("model: inherit")
    expect(result).toContain("readonly: true")
    expect(result).not.toMatch(/^tools:/m)
    expect(result).toContain("You are a test agent.")
  })

  it("keeps cursor agents writable when any write-capable tool is allowed", () => {
    const bashOnly = sampleAgent.replace("tools: Read, Glob, Grep", "tools: Bash")
    const noTools = sampleAgent.replace("tools: Read, Glob, Grep\n", "")
    expect(transformAgent(bashOnly, "cursor")).not.toContain("readonly")
    expect(transformAgent(noTools, "cursor")).not.toContain("readonly")
  })

  it("remaps model when modelMap is provided", () => {
    const result = transformAgent(sampleAgent, "claude", { haiku: "us.anthropic.claude-haiku-4-5-20251001" })
    expect(result).toContain("model: us.anthropic.claude-haiku-4-5-20251001")
    expect(result).not.toContain("model: haiku")
  })
})

describe("stripFrontmatter", () => {
  it("removes frontmatter and keeps the body", () => {
    const result = stripFrontmatter(sampleSkill)
    expect(result).toContain("# Test Skill")
    expect(result).toContain(".context/plans")
    expect(result).not.toMatch(/^name:/m)
    expect(result).not.toMatch(/^model:/m)
  })
})

describe("scanModels", () => {
  it.effect("collects unique models from agents only", () =>
    Effect.gen(function*() {
      const { layer: fsLayer } = makeMemoryFs({
        "/src/agents/a.md": sampleAgent,
        "/src/project-skills/s.md": sampleSkill
      })

      const models = yield* scanModels("/src").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))
      expect(models).toEqual(new Set(["haiku"]))
    }))
})

describe("deepMerge", () => {
  it("adds missing keys and merges arrays", () => {
    const target = { permissions: { allow: ["a"] } }
    expect(deepMerge(target, { permissions: { allow: ["b"], extra: true } })).toBe(true)
    expect(target).toEqual({ permissions: { allow: ["a", "b"], extra: true } })
  })

  it("does not overwrite existing primitive keys", () => {
    const target = { a: 1 }
    expect(deepMerge(target, { a: 2 })).toBe(false)
    expect(target).toEqual({ a: 1 })
  })
})

describe("loadProjectSettings", () => {
  it.effect("defaults to all skills when settings do not exist", () =>
    Effect.gen(function*() {
      const { layer: fsLayer } = makeMemoryFs({}, ["/project"])

      const settings = yield* loadProjectSettings("/project", ["a.md", "b.md"]).pipe(
        Effect.provide(Layer.mergeAll(fsLayer, Path.layer))
      )

      expect(settings).toEqual({ skills: ["a.md", "b.md"] })
    }))

  it.effect("filters unknown stored skills", () =>
    Effect.gen(function*() {
      const { layer: fsLayer } = makeMemoryFs({
        "/project/.context/settings.json": JSON.stringify({ skills: ["a.md", "missing.md"] })
      }, ["/project", "/project/.context"])

      const settings = yield* loadProjectSettings("/project", ["a.md", "b.md"]).pipe(
        Effect.provide(Layer.mergeAll(fsLayer, Path.layer))
      )

      expect(settings).toEqual({ skills: ["a.md"] })
    }))
})

describe("syncProject", () => {
  it.effect("writes selected skills, updates AGENTS, and stores settings", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/project-skills/test-skill.md": sampleSkill,
        "/src/project-skills/second-skill.md": sampleSkill.replace("test-skill", "second-skill")
      }, ["/project"])

      const synced = yield* syncProject("/src", "/project", ["test-skill.md"]).pipe(
        Effect.provide(Layer.mergeAll(fsLayer, Path.layer))
      )

      expect(synced).toEqual(["test-skill.md"])
      expect(written.get("/project/.context/skills/test-skill.md")).toContain("# Test Skill")
      expect(written.get("/project/.context/settings.json")).toBe('{"skills":["test-skill.md"]}')

      const agents = written.get("/project/AGENTS.md")!
      expect(agents).toContain("<!-- dotai skills table start -->")
      expect(agents).toContain("`./.context/skills/test-skill.md`")
      expect(agents).not.toContain("second-skill.md")
    }))

  it.effect("removes deselected managed skill files", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, removed } = makeMemoryFs({
        "/src/project-skills/test-skill.md": sampleSkill,
        "/project/.context/skills/test-skill.md": "old"
      }, ["/project", "/project/.context", "/project/.context/skills"])

      yield* syncProject("/src", "/project", []).pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(removed.has("/project/.context/skills/test-skill.md")).toBe(true)
    }))

  it.effect("replaces an existing managed AGENTS section and preserves surrounding content", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/project-skills/test-skill.md": sampleSkill,
        "/project/AGENTS.md": [
          "# Project Notes",
          "",
          "<!-- dotai skills table start -->",
          "old",
          "<!-- dotai skills table end -->",
          "",
          "Keep this"
        ].join("\n")
      }, ["/project"])

      yield* syncProject("/src", "/project", ["test-skill.md"]).pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      const agents = written.get("/project/AGENTS.md")!
      expect(agents).toContain("# Project Notes")
      expect(agents).toContain("Keep this")
      expect(agents).not.toContain("\nold\n")
      expect(agents).toContain("`./.context/skills/test-skill.md`")
    }))
})

describe("syncTarget", () => {
  it.effect("syncs agent files for claude", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/ship.md": sampleSkill
      }, ["/out"])

      const skipped = yield* syncTarget("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(false)
      expect(written.get("/out/agents/code-tracer.md")).toContain("name: test-agent")
      expect(written.get("/out/skills/ship/SKILL.md")).toContain("model: claude-sonnet-4-20250514")
    }))

  it.effect("removes retired claude agents and renamed global skills", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/change-audit.md": sampleSkill,
        "/out/agents/reviewer-logic.md": "stale",
        "/out/agents/deep-dive.md": "stale",
        "/out/agents/fast-lookup.md": "stale",
        "/out/agents/quick-dive.md": "stale",
        "/out/agents/plan-reviewer-logic.md": "stale",
        "/out/skills/deep-review/SKILL.md": "stale"
      }, ["/out"])

      yield* syncTarget("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(removed.has("/out/agents/reviewer-logic.md")).toBe(true)
      expect(removed.has("/out/agents/deep-dive.md")).toBe(true)
      expect(removed.has("/out/agents/fast-lookup.md")).toBe(true)
      expect(removed.has("/out/agents/quick-dive.md")).toBe(true)
      expect(removed.has("/out/agents/plan-reviewer-logic.md")).toBe(true)
      expect(removed.has("/out/skills/deep-review")).toBe(true)
    }))

  it.effect("applies model remapping during agent sync", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/a.md": sampleAgent,
        "/src/global-skills/ship.md": sampleSkill
      }, ["/out"])

      yield* syncTarget("/src", "/out", "claude", {
        haiku: "bedrock-haiku",
        "claude-sonnet-4-20250514": "bedrock-sonnet"
      }).pipe(
        Effect.provide(Layer.mergeAll(fsLayer, Path.layer))
      )

      expect(written.get("/out/agents/a.md")).toContain("model: bedrock-haiku")
      expect(written.get("/out/skills/ship/SKILL.md")).toContain("model: bedrock-sonnet")
    }))

  it.effect("skips target when target directory does not exist", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/a.md": sampleAgent
      })

      const skipped = yield* syncTarget("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(true)
      expect(written.size).toBe(0)
    }))

  it.effect("syncs global skills even when there are no agents", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/global-skills/ship.md": sampleSkill
      }, ["/out"])

      const skipped = yield* syncTarget("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(false)
      expect(written.get("/out/skills/ship/SKILL.md")).toContain("# Test Skill")
    }))

  it.effect("writes global instructions to CLAUDE.md for claude", () =>
    Effect.gen(function*() {
      const instructions = `# Base Rules

Use the canonical instructions.
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/instructions.codex.md": "# Codex Rules\n",
        "/src/instructions.md": instructions
      }, ["/out"])

      yield* syncTarget("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get("/out/CLAUDE.md")).toBe(instructions)
    }))

  it.effect("prepends the claude only prefix to CLAUDE.md", () =>
    Effect.gen(function*() {
      const claudeInstructions = `# Working Agreement

Complete ambiguous work instead of asking.
`
      const instructions = `# Base Rules

Use the canonical instructions.
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/instructions.claude.md": claudeInstructions,
        "/src/instructions.codex.md": "# Codex Rules\n",
        "/src/instructions.md": instructions
      }, ["/out"])

      yield* syncTarget("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get("/out/CLAUDE.md")).toBe(`${claudeInstructions.trim()}\n\n${instructions}`)
    }))

  it.effect("does not send the claude only prefix to kimi", () =>
    Effect.gen(function*() {
      const instructions = `# Base Rules

Use the canonical instructions.
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/instructions.claude.md": "# Working Agreement\n",
        "/src/instructions.md": instructions
      }, ["/out"])

      yield* syncTarget("/src", "/out", "kimi").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get("/out/AGENTS.md")).toBe(instructions)
    }))

  it.effect("syncs agent files for opencode", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/ship.md": sampleSkill,
        "/src/instructions.codex.md": "# Codex Rules\n",
        "/src/instructions.md": "# Base Rules\n"
      }, ["/out"])

      yield* syncTarget("/src", "/out", "opencode").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      const agent = written.get("/out/agents/code-tracer.md")!
      expect(agent).toContain("mode: subagent")
      expect(agent).not.toMatch(/^name:/m)
      expect(agent).toContain("bash: false")
      expect(written.get("/out/skills/ship/SKILL.md")).not.toContain("model:")
      expect(written.has("/out/CLAUDE.md")).toBe(false)
      expect(written.has("/out/AGENTS.md")).toBe(false)
    }))

  it.effect("removes retired opencode agents", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/out/agents/reviewer-behavioral.md": "stale"
      }, ["/out"])

      yield* syncTarget("/src", "/out", "opencode").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(removed.has("/out/agents/reviewer-behavioral.md")).toBe(true)
    }))

  it.effect("syncs cursor agents and removes retired ones without touching skills or instructions", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/ship.md": sampleSkill,
        "/src/instructions.md": "# Base Rules\n",
        "/out/agents/reviewer-logic.md": "stale",
        "/out/skills/deep-review/SKILL.md": "custom"
      }, ["/out"])

      const skipped = yield* syncTarget("/src", "/out", "cursor").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(false)
      expect(written.get("/out/agents/code-tracer.md")).toContain("model: inherit")
      expect(removed.has("/out/agents/reviewer-logic.md")).toBe(true)
      expect(removed.has("/out/skills/deep-review")).toBe(false)
      expect([...written.keys()]).toEqual(["/out/agents/code-tracer.md"])
    }))

  it.effect("mirrors cursor agents into a workspace with a managed gitignore", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/agents/web-search.md": sampleAgent,
        "/ws/.cursor/agents/reviewer-logic.md": "stale",
        "/ws/.cursor/agents/own-agent.md": "custom",
        "/ws/.cursor/agents/.gitignore": "notes.txt\n\n# --- dotai agents start ---\nold.md\n# --- dotai agents end ---\n"
      }, ["/ws"])

      const skipped = yield* syncCursorWorkspace("/src", "/ws").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(false)
      expect(written.get("/ws/.cursor/agents/code-tracer.md")).toBe(transformAgent(sampleAgent, "cursor"))
      expect(removed.has("/ws/.cursor/agents/reviewer-logic.md")).toBe(true)
      expect(removed.has("/ws/.cursor/agents/own-agent.md")).toBe(false)
      expect(written.get("/ws/.cursor/agents/.gitignore")).toBe(
        "notes.txt\n\n# --- dotai agents start ---\n.gitignore\ncode-tracer.md\nweb-search.md\n# --- dotai agents end ---\n"
      )
    }))

  it.effect("skips a cursor workspace that does not exist", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({ "/src/agents/code-tracer.md": sampleAgent })

      const skipped = yield* syncCursorWorkspace("/src", "/missing").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(true)
      expect(written.size).toBe(0)
    }))

  it.effect("syncs codex agent files and config entries", () =>
    Effect.gen(function*() {
      const codexInstructions = `# Codex Rules

Run independent tool calls concurrently.
`
      const instructions = `# Base Rules

Use the canonical Codex instructions.
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/ship.md": sampleSkill,
        "/src/instructions.codex.md": codexInstructions,
        "/src/instructions.md": instructions
      }, ["/out"])

      yield* syncTarget("/src", "/out", "codex").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get("/out/agents/code-tracer.toml")).toContain("developer_instructions")
      expect(written.get("/out/config.toml")).toContain("[agents.code-tracer]")
      expect(written.get("/out/AGENTS.md")).toBe(`${codexInstructions.trim()}\n\n${instructions}`)
      expect(written.get("/out/skills/ship/SKILL.md")).not.toContain("model:")
    }))

  it.effect("removes retired codex agents and preserves unmanaged config", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/out/agents/effect-reviewer.toml": "stale",
        "/out/config.toml": [
          "approval_policy = \"never\"",
          "",
          "# --- dotai agents start ---",
          "[agents.effect-reviewer]",
          "config_file = \"agents/effect-reviewer.toml\"",
          "# --- dotai agents end ---",
          ""
        ].join("\n")
      }, ["/out"])

      yield* syncTarget("/src", "/out", "codex").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(removed.has("/out/agents/effect-reviewer.toml")).toBe(true)
      expect(written.get("/out/config.toml")).toContain("approval_policy = \"never\"")
      expect(written.get("/out/config.toml")).not.toContain("[agents.effect-reviewer]")
    }))

  it.effect("preserves retired resources when a codex sync fails before registration", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, removed } = makeMemoryFs({
        "/src/agents/retained.md": sampleAgent,
        "/src/global-skills/change-audit.md": sampleSkill,
        "/out/agents/effect-reviewer.toml": "stale",
        "/out/skills/deep-review/SKILL.md": "stale",
        "/out/config.toml": [
          "# --- dotai agents start ---",
          "[agents.effect-reviewer]",
          'config_file = "agents/effect-reviewer.toml"',
          "# --- dotai agents end ---",
          ""
        ].join("\n")
      }, ["/out"], new Set(["/out/agents/retained.toml"]))

      const exit = yield* Effect.exit(
        syncTarget("/src", "/out", "codex").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))
      )

      expect(exit._tag).toBe("Failure")
      expect(removed.has("/out/agents/effect-reviewer.toml")).toBe(false)
      expect(removed.has("/out/skills/deep-review")).toBe(false)
    }))

  it.effect("copies shared instructions unchanged when codex instructions are absent", () =>
    Effect.gen(function*() {
      const instructions = "# Base Rules\n"
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/instructions.md": instructions
      }, ["/out"])

      yield* syncTarget("/src", "/out", "codex").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get("/out/AGENTS.md")).toBe(instructions)
    }))

  it.effect("copies shared instructions unchanged when codex instructions are blank", () =>
    Effect.gen(function*() {
      const instructions = "\n# Base Rules\n\n"
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/instructions.codex.md": " \n\t",
        "/src/instructions.md": instructions
      }, ["/out"])

      yield* syncTarget("/src", "/out", "codex").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get("/out/AGENTS.md")).toBe(instructions)
    }))

  it.effect("syncs kimi agents, skills, and global instructions", () =>
    Effect.gen(function*() {
      const instructions = `# Base Rules

Use the canonical global instructions.
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/planning.md": sampleSkill,
        "/src/instructions.md": instructions
      }, ["/out"])

      const skipped = yield* syncTarget("/src", "/out", "kimi").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(false)
      const agent = written.get("/out/agents/code-tracer.md")!
      expect(agent).toContain("name: test-agent")
      expect(agent).toContain("tools: Read, Glob, Grep")
      expect(agent).not.toMatch(/^model:/m)
      expect(written.get("/out/skills/planning/SKILL.md")).toContain("name: test-skill")
      expect(written.get("/out/skills/planning/SKILL.md")).not.toContain("model:")
      expect(written.get("/out/AGENTS.md")).toBe(instructions)
    }))

  it.effect("syncs kimi-desktop agents, skills, instructions, and kernel config", () =>
    Effect.gen(function*() {
      const instructions = `# Base Rules

Use the canonical global instructions.
`
      const existingConfig = `default_model = "k2d6-agent"

[providers.daimon-kimi-code]
type = "kimi"
api_key = "secret-stays"
`
      const genericAgentsDir = `${process.env.HOME}/.agents/agents`
      const { layer: fsLayer, written, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/global-skills/planning.md": sampleSkill,
        "/src/instructions.md": instructions,
        "/out/config.json": JSON.stringify({ agents: { entries: { main: { workDir: "/desktop-workspace" } } } }),
        "/out/runtime/kimi-code/config.toml": existingConfig,
        [`${genericAgentsDir}/effect-reviewer.md`]: "stale"
      }, ["/out"])

      const skipped = yield* syncTarget("/src", "/out", "kimi-desktop").pipe(
        Effect.provide(Layer.mergeAll(fsLayer, Path.layer))
      )

      expect(skipped).toBe(false)

      const agent = written.get("/out/user/agents/code-tracer.md")!
      expect(agent).toContain("name: test-agent")
      expect(agent).toContain("tools: Read, Glob, Grep")
      expect(agent).not.toMatch(/^model:/m)

      // agents are mirrored to the generic ~/.agents/agents directory, and
      // retired agents are cleaned from it too
      expect(written.get(`${genericAgentsDir}/code-tracer.md`)).toBe(agent)
      expect(removed.has(`${genericAgentsDir}/effect-reviewer.md`)).toBe(true)

      expect(written.get("/out/skills/planning/SKILL.md")).toContain("name: test-skill")
      expect(written.get("/out/skills/planning/SKILL.md")).not.toContain("model:")
      // instructions land in the session workspace from config.json, not the kernel home
      expect(written.get("/desktop-workspace/AGENTS.md")).toBe(instructions)
      expect(written.has("/out/runtime/kimi-code/home/AGENTS.md")).toBe(false)

      const config = written.get("/out/runtime/kimi-code/config.toml")!
      expect(config).toContain('extra_agent_dirs = ["/out/user/agents"]')
      expect(config).toContain('extra_skill_dirs = ["/out/skills"]')
      // top-level keys must land before the first [table] header
      expect(config.indexOf("extra_agent_dirs")).toBeLessThan(config.indexOf("[providers.daimon-kimi-code]"))
      // existing content (including credentials) is preserved
      expect(config).toContain('api_key = "secret-stays"')
      expect(config).toContain('default_model = "k2d6-agent"')
    }))

  it.effect("replaces the managed kimi-desktop config block on re-sync", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent
      }, ["/out"])

      yield* syncTarget("/src", "/out", "kimi-desktop").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))
      yield* syncTarget("/src", "/out", "kimi-desktop").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      const config = written.get("/out/runtime/kimi-code/config.toml")!
      expect(config.split("dotai desktop start").length - 1).toBe(1)
      expect(config.split("dotai desktop end").length - 1).toBe(1)
    }))

  it.effect("falls back to the default desktop workspace when config.json is missing or invalid", () =>
    Effect.gen(function*() {
      const instructions = "# Base Rules\n"
      const defaultWorkspace = `${process.env.HOME}/Documents/kimi/workspace`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/instructions.md": instructions,
        "/out/config.json": "not json {"
      }, ["/out"])

      yield* syncTarget("/src", "/out", "kimi-desktop").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(written.get(`${defaultWorkspace}/AGENTS.md`)).toBe(instructions)
    }))

  it.effect("merges canonical kimi-desktop.toml settings into the kernel config", () =>
    Effect.gen(function*() {
      const canonicalToml = `[loop_control]
max_steps_per_turn = 2000
max_retries_per_step = 15
`
      const existingConfig = `default_model = "k2d6-agent"

[loop_control]
max_steps_per_turn = 100

[providers.daimon-kimi-code]
type = "kimi"
api_key = "secret-stays"
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/kimi-desktop.toml": canonicalToml,
        "/out/runtime/kimi-code/config.toml": existingConfig
      }, ["/out"])

      yield* syncTarget("/src", "/out", "kimi-desktop").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      const config = written.get("/out/runtime/kimi-code/config.toml")!
      // existing key updated in place inside its table
      expect(config).toContain("max_steps_per_turn = 2000")
      expect(config).not.toContain("max_steps_per_turn = 100")
      // missing key added to the existing table, before the next table header
      expect(config).toContain("max_retries_per_step = 15")
      expect(config.indexOf("max_retries_per_step")).toBeLessThan(config.indexOf("[providers.daimon-kimi-code]"))
      // unrelated content preserved
      expect(config).toContain('api_key = "secret-stays"')
    }))

  it.effect("appends missing tables from canonical kimi-desktop.toml at the end", () =>
    Effect.gen(function*() {
      const canonicalToml = `[loop_control]
max_steps_per_turn = 2000
`
      const existingConfig = `default_model = "k2d6-agent"

[providers.daimon-kimi-code]
type = "kimi"
`
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/kimi-desktop.toml": canonicalToml,
        "/out/runtime/kimi-code/config.toml": existingConfig
      }, ["/out"])

      yield* syncTarget("/src", "/out", "kimi-desktop").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      const config = written.get("/out/runtime/kimi-code/config.toml")!
      expect(config.trimEnd().endsWith("[loop_control]\nmax_steps_per_turn = 2000")).toBe(true)
      expect(config).toContain('default_model = "k2d6-agent"')
    }))
})

describe("syncConfig", () => {
  it.effect("copies opencode config verbatim", () =>
    Effect.gen(function*() {
      const canonical = JSON.stringify({ permission: { read: "allow" } })
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/opencode.json": canonical
      }, ["/out"])

      const skipped = yield* syncConfig("/src", "/out", "opencode").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(false)
      expect(JSON.parse(written.get("/out/opencode.json")!)).toEqual(JSON.parse(canonical))
    }))

  it.effect("merges claude config into existing settings", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/claude.json": JSON.stringify({ permissions: { additionalDirectories: ["~/src"] } }),
        "/out/settings.json": JSON.stringify({ permissions: { allow: ["Bash(bun)"] } })
      }, ["/out"])

      yield* syncConfig("/src", "/out", "claude").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(JSON.parse(written.get("/out/settings.json")!)).toEqual({
        permissions: {
          allow: ["Bash(bun)"],
          additionalDirectories: ["~/src"]
        }
      })
    }))

  it.effect("skips config sync when target directory does not exist", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({
        "/src/opencode.json": JSON.stringify({ permission: { read: "allow" } })
      })

      const skipped = yield* syncConfig("/src", "/out", "opencode").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(skipped).toBe(true)
      expect(written.size).toBe(0)
    }))
})

describe("CLI", () => {
  it("exports a runnable CLI", () => {
    expect(run).toBeDefined()
  })
})

describe("defaultHome", () => {
  it("resolves from the script directory when run through the bun runtime", () => {
    expect(defaultHome("/opt/homebrew/Cellar/bun/1.3.9/bin/bun", "/repo/ai/src")).toBe("/repo/ai")
  })

  it("resolves from the compiled binary location", () => {
    expect(defaultHome("/Users/x/dotfiles/ai/bin/dotai", "/$bunfs/root/src")).toBe("/Users/x/dotfiles/ai")
  })
})

describe("antigravity", () => {
  const instructions = (sections: number, sectionBytes: number) =>
    "# Working Agreement\n\nApplies to every chat.\n\n" +
    Array.from({ length: sections }, (_, i) => `## Section ${i + 1}\n\n${"x".repeat(sectionBytes)}\n`).join("\n")

  it("splits instructions at sections into chunks under the cap, losing nothing", () => {
    const source = instructions(6, 9_000)
    const chunks = splitInstructions(source, 22_000)
    expect(chunks.length).toBe(3)
    for (const chunk of chunks) expect(Buffer.byteLength(chunk)).toBeLessThan(22_000)
    expect(chunks[0].startsWith("# Working Agreement")).toBe(true)
    expect(chunks.join("\n").replace(/\s+/g, "")).toBe(source.replace(/\s+/g, ""))
  })

  it("refuses a single section larger than the cap", () => {
    expect(() => splitInstructions(instructions(1, 30_000), 22_000)).toThrow(/Section 1/)
  })

  it.effect("writes always-on rules, quoted agents, skills and local MCP servers, keeping other servers", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written, removed } = makeMemoryFs({
        "/src/agents/code-tracer.md": "---\nname: code-tracer\ndescription: Traces code. Use when: a module\ntools: Read, Grep\nmodel: opus\n---\nYou trace code.\n",
        "/src/global-skills/ship.md": sampleSkill,
        "/src/instructions.md": instructions(4, 9_000),
        "/src/opencode.json": JSON.stringify({
          mcp: {
            linear: { type: "remote", url: "https://mcp.linear.app/sse" },
            teams: { type: "local", command: ["/usr/bin/node", "/x/teams.mjs"], enabled: true },
            off: { type: "local", command: ["/bin/off"], enabled: false }
          }
        }),
        "/gemini/config/mcp_config.json": JSON.stringify({ mcpServers: { mine: { command: "/bin/mine" } } }),
        "/gemini/config/rules/dotai-instructions-09.md": "stale chunk",
        "/gemini/config/rules/own.md": "user rule"
      }, ["/gemini", "/profiles"])

      const result = yield* syncAntigravity("/src", "/gemini", "/profiles").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      expect(result?.ruleFiles).toBe(2)
      expect(written.get("/gemini/config/rules/dotai-instructions-01.md")?.startsWith("---\ntrigger: always_on\n---\n# Working Agreement")).toBe(true)
      expect(written.get("/gemini/config/rules/dotai-instructions-02.md")).toContain("## Section 3")
      expect(removed.has("/gemini/config/rules/dotai-instructions-09.md")).toBe(true)
      expect(removed.has("/gemini/config/rules/own.md")).toBe(false)
      expect(written.get("/gemini/config/agents/code-tracer.md")).toBe(
        '---\nname: code-tracer\ndescription: "Traces code. Use when: a module"\n---\nYou trace code.\n'
      )
      expect(written.get("/gemini/config/skills/ship/SKILL.md")).not.toContain("model:")
      expect(JSON.parse(written.get("/gemini/config/mcp_config.json")!)).toEqual({
        mcpServers: { mine: { command: "/bin/mine" }, teams: { command: "/usr/bin/node", args: ["/x/teams.mjs"] } }
      })
    }))

  it.effect("links T3 Code's private Antigravity profiles to the shared config, leaving the profile's own content alone", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, links } = makeMemoryFs({
        "/src/agents/code-tracer.md": sampleAgent,
        "/src/opencode.json": "{}",
        "/profiles/a/config/mcp_config.json": "",
        "/profiles/b/config/mcp_config.json": JSON.stringify({ mcpServers: { own: { command: "/bin/own" } } }),
        "/profiles/b/config/rules/own.md": "profile rule"
      }, ["/gemini", "/profiles"], new Set(), { "/profiles/b/config/agents": "/elsewhere" })

      const result = yield* syncAntigravity("/src", "/gemini", "/profiles").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))

      for (const entry of ["rules", "agents", "skills", "mcp_config.json"]) {
        expect(links.get(`/profiles/a/config/${entry}`)).toBe(`/gemini/config/${entry}`)
      }
      expect(links.get("/profiles/b/config/agents")).toBe("/gemini/config/agents")
      expect(links.has("/profiles/b/config/mcp_config.json")).toBe(false)
      expect(links.has("/profiles/b/config/rules")).toBe(false)
      expect(result?.profiles.skipped.sort()).toEqual(["/profiles/b/config/mcp_config.json", "/profiles/b/config/rules"])
    }))

  it.effect("skips Antigravity when ~/.gemini does not exist", () =>
    Effect.gen(function*() {
      const { layer: fsLayer, written } = makeMemoryFs({ "/src/agents/code-tracer.md": sampleAgent })
      const result = yield* syncAntigravity("/src", "/gemini", "/profiles").pipe(Effect.provide(Layer.mergeAll(fsLayer, Path.layer)))
      expect(result).toBeUndefined()
      expect(written.size).toBe(0)
    }))
})
