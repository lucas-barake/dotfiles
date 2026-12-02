import { realpathSync } from "node:fs"
import { basename, dirname } from "node:path"
import { Schema } from "effect"
import * as Console from "effect/Console"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import * as Command from "effect/unstable/cli/Command"
import * as Flag from "effect/unstable/cli/Flag"
import * as Prompt from "effect/unstable/cli/Prompt"
import { agentToToml, parseFrontmatter, stripFrontmatter, transformAgent, transformSkill, type Target } from "./transform.ts"

const targetPaths: Record<Target, string> = {
  claude: `${process.env.HOME}/.claude`,
  opencode: `${process.env.HOME}/.config/opencode`,
  codex: `${process.env.HOME}/.codex`,
  kimi: process.env.KIMI_CODE_HOME ?? `${process.env.HOME}/.kimi-code`,
  "kimi-desktop": `${process.env.HOME}/Library/Application Support/kimi-desktop/daimon-share/daimon`,
  cursor: `${process.env.HOME}/.cursor`,
  antigravity: `${process.env.HOME}/.gemini`
}

const allTargets: ReadonlyArray<Target> = ["claude", "opencode", "codex", "kimi", "kimi-desktop", "cursor", "antigravity"]

// T3 Code gives each Antigravity provider instance a private GEMINI_HOME here.
const t3AntigravityProfiles = `${process.env.HOME}/.t3/userdata/providers/antigravity`

const configFiles: Partial<Record<Target, { source: string; target: string; merge: boolean }>> = {
  claude: { source: "claude.json", target: "settings.json", merge: true },
  opencode: { source: "opencode.json", target: "opencode.json", merge: false }
}

// Under `bun run src/bin.ts`, execPath is the bun runtime, not the compiled
// dotai binary, so the repo root has to come from this module's location.
export const defaultHome = (execPath: string, moduleDir: string): string =>
  basename(execPath) === "bun" ? dirname(moduleDir) : dirname(dirname(execPath))

const ProjectSettings = Schema.Struct({
  skills: Schema.Array(Schema.String)
})

const ProjectSettingsFile = Schema.fromJsonString(ProjectSettings)

const CODEX_AGENTS_START = "# --- dotai agents start ---"
const CODEX_AGENTS_END = "# --- dotai agents end ---"
const PROJECT_SKILLS_START = "<!-- dotai skills table start -->"
const PROJECT_SKILLS_END = "<!-- dotai skills table end -->"
const RETIRED_AGENT_NAMES = [
  "deep-dive",
  "effect-idiom-reviewer",
  "fast-lookup",
  "plan-reviewer-behavioral",
  "plan-reviewer-concurrency",
  "plan-reviewer-data-integrity",
  "plan-reviewer-logic",
  "plan-reviewer-references",
  "plan-reviewer-rules",
  "plan-reviewer-security",
  "plan-test-reviewer",
  "quick-dive",
  "effect-reviewer",
  "reuse-reviewer",
  "reviewer-behavioral",
  "reviewer-logic"
] as const
const RETIRED_GLOBAL_SKILL_NAMES = ["deep-review"] as const

const DESKTOP_CONFIG_START = "# --- dotai desktop start ---"
const DESKTOP_CONFIG_END = "# --- dotai desktop end ---"
const CURSOR_IGNORE_START = "# --- dotai agents start ---"
const CURSOR_IGNORE_END = "# --- dotai agents end ---"

const removeRetiredProviderAssets = (
  targetDir: string,
  target: Target,
  agentsDirName = "agents",
  options: { skills: boolean } = { skills: true }
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const targetAgentExtension = target === "codex" ? ".toml" : ".md"

    yield* Effect.forEach(
      RETIRED_AGENT_NAMES,
      (name) => fs.remove(p.join(targetDir, agentsDirName, `${name}${targetAgentExtension}`), { force: true }),
      { concurrency: "unbounded" }
    )
    if (!options.skills) return
    yield* Effect.forEach(
      RETIRED_GLOBAL_SKILL_NAMES,
      (skillName) =>
        Effect.gen(function*() {
          yield* fs.remove(p.join(targetDir, "skills", skillName), { recursive: true, force: true })
          yield* fs.remove(p.join(targetDir, "skills", `${skillName}.md`), { force: true })
        }),
      { concurrency: "unbounded" }
    )
  })

const readModelMap = (home: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const mapperPath = p.join(home, "model-mapper.json")
    if (!(yield* fs.exists(mapperPath))) return undefined
    return JSON.parse(yield* fs.readFileString(mapperPath)) as Record<string, string>
  })

const readCursorWorkspaces = (home: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const listPath = p.join(home, "cursor-workspaces.json")
    if (!(yield* fs.exists(listPath))) return [] as ReadonlyArray<string>
    return JSON.parse(yield* fs.readFileString(listPath)) as ReadonlyArray<string>
  })

const writeAgents = (sourceDir: string, agentsDir: string, target: Target, modelMap?: Record<string, string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const agentFiles = (yield* fs.readDirectory(p.join(sourceDir, "agents"))).filter((file) => file.endsWith(".md"))
    yield* fs.makeDirectory(agentsDir, { recursive: true })
    yield* Effect.forEach(
      agentFiles,
      (file) =>
        Effect.gen(function*() {
          const content = yield* fs.readFileString(p.join(sourceDir, "agents", file))
          yield* fs.writeFileString(p.join(agentsDir, file), transformAgent(content, target, modelMap) as string)
        }),
      { concurrency: "unbounded" }
    )
    return agentFiles.sort()
  })

const readCanonicalSkills = (sourceDir: string, kind: "global-skills" | "project-skills") =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const skillsDir = p.join(sourceDir, kind)
    if (!(yield* fs.exists(skillsDir))) return [] as Array<{ content: string; description: string; fileName: string }>
    const entries = yield* fs.readDirectory(skillsDir)

    const skills = yield* Effect.forEach(
      entries.filter((entry) => entry.endsWith(".md")),
      (fileName) =>
        Effect.gen(function*() {
          const content = yield* fs.readFileString(p.join(skillsDir, fileName))
          const { fields } = parseFrontmatter(content)
          const description = fields.find(([key]) => key === "description")?.[1] ?? ""
          return { content, description, fileName }
        }),
      { concurrency: "unbounded" }
    )

    return skills.sort((left, right) => left.fileName.localeCompare(right.fileName))
  })

export const scanModels = (sourceDir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const models = new Set<string>()
    const agentFiles = yield* fs.readDirectory(p.join(sourceDir, "agents"))

    yield* Effect.forEach(
      agentFiles.filter((file) => file.endsWith(".md")),
      (file) =>
        Effect.gen(function*() {
          const content = yield* fs.readFileString(p.join(sourceDir, "agents", file))
          const { fields } = parseFrontmatter(content)
          const model = fields.find(([key]) => key === "model")?.[1]
          if (model) models.add(model)
        }),
      { concurrency: "unbounded" }
    )

    return models
  })

export const deepMerge = (target: Record<string, any>, source: Record<string, any>): boolean => {
  let changed = false
  for (const key of Object.keys(source)) {
    if (Array.isArray(source[key]) && Array.isArray(target[key])) {
      const merged = [...new Set([...target[key], ...source[key]])]
      if (merged.length !== target[key].length) {
        target[key] = merged
        changed = true
      }
      continue
    }

    if (
      typeof source[key] === "object" && source[key] !== null &&
      typeof target[key] === "object" && target[key] !== null &&
      !Array.isArray(source[key])
    ) {
      if (deepMerge(target[key], source[key])) changed = true
      continue
    }

    if (!(key in target)) {
      target[key] = source[key]
      changed = true
    }
  }
  return changed
}

const escapeTomlString = (value: string) => JSON.stringify(value)

const replaceManagedBlock = (existing: string, startMarker: string, endMarker: string, block: string) => {
  const startIndex = existing.indexOf(startMarker)
  const endIndex = existing.indexOf(endMarker)

  if (startIndex >= 0 && endIndex > startIndex) {
    const before = existing.slice(0, startIndex).trimEnd()
    const after = existing.slice(endIndex + endMarker.length).trimStart()
    const prefix = before.length > 0 ? `${before}\n\n` : ""
    const suffix = after.length > 0 ? `\n\n${after}` : "\n"
    return `${prefix}${block}${suffix}`
  }

  return existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`
}

const renderSkillsSection = (skills: ReadonlyArray<{ fileName: string; description: string }>) => {
  if (skills.length === 0) {
    return [
      PROJECT_SKILLS_START,
      "## Skills",
      "",
      "Read the relevant skills for the current task.",
      "",
      "No skills selected.",
      PROJECT_SKILLS_END
    ].join("\n")
  }

  const rows = skills
    .map((skill) => `| \`./.context/skills/${skill.fileName}\` | ${skill.description.replace(/\|/g, "\\|")} |`)
    .join("\n")

  return [
    PROJECT_SKILLS_START,
    "## Skills",
    "",
    "Read the relevant skills for the current task.",
    "",
    "| Skill path | Description |",
    "| --- | --- |",
    rows,
    PROJECT_SKILLS_END
  ].join("\n")
}

const syncProviderSkills = (
  sourceDir: string,
  targetDir: string,
  target: Target,
  modelMap?: Record<string, string>
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const skillsDir = p.join(targetDir, "skills")
    const globalSkills = yield* readCanonicalSkills(sourceDir, "global-skills")

    yield* fs.makeDirectory(skillsDir, { recursive: true })
    yield* Effect.forEach(
      globalSkills,
      (skill) =>
        Effect.gen(function*() {
          const skillName = skill.fileName.replace(/\.md$/, "")
          yield* fs.remove(p.join(skillsDir, skill.fileName), { force: true })
          const targetSkillDir = p.join(skillsDir, skillName)
          yield* fs.makeDirectory(targetSkillDir, { recursive: true })
          yield* fs.writeFileString(
            p.join(targetSkillDir, "SKILL.md"),
            transformSkill(skill.content, target, modelMap)
          )
        }),
      { concurrency: "unbounded" }
    )
  })

const syncInstructions = (sourceDir: string, targetDir: string, fileName: string, prefixFileName?: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const sourcePath = p.join(sourceDir, "instructions.md")

    if (!(yield* fs.exists(sourcePath))) return

    if (prefixFileName) {
      const prefixPath = p.join(sourceDir, prefixFileName)
      if (yield* fs.exists(prefixPath)) {
        const prefix = (yield* fs.readFileString(prefixPath)).trim()
        if (prefix.length > 0) {
          const instructions = (yield* fs.readFileString(sourcePath)).trimStart()
          yield* fs.writeFileString(p.join(targetDir, fileName), `${prefix}\n\n${instructions}`)
          return
        }
      }
    }

    yield* fs.copyFile(sourcePath, p.join(targetDir, fileName))
  })

// TOML top-level keys must appear before any [table] header, so a new managed
// block is inserted before the first table instead of appended at the end.
const upsertDesktopConfig = (existing: string, block: string) => {
  const startIndex = existing.indexOf(DESKTOP_CONFIG_START)
  const endIndex = existing.indexOf(DESKTOP_CONFIG_END)
  if (startIndex >= 0 && endIndex > startIndex) {
    return replaceManagedBlock(existing, DESKTOP_CONFIG_START, DESKTOP_CONFIG_END, block)
  }

  const lines = existing.split("\n")
  const firstTable = lines.findIndex((line) => line.startsWith("["))
  if (firstTable === -1) {
    return existing.trim().length > 0 ? `${existing.trimEnd()}\n\n${block}\n` : `${block}\n`
  }

  const head = lines.slice(0, firstTable).join("\n").trimEnd()
  const tail = lines.slice(firstTable).join("\n")
  return head.length > 0 ? `${head}\n\n${block}\n\n${tail}` : `${block}\n\n${tail}`
}

// Merges `[table]` sections from a canonical TOML fragment into an existing
// TOML document: existing keys are updated in place inside their table,
// missing keys are added right after the table header, and missing tables
// are appended at the end. Everything else in the document is preserved.
export const mergeTomlTables = (existing: string, fragment: string) => {
  const fragmentSections: Array<{ table: string; entries: Array<string> }> = []
  for (const line of fragment.split("\n")) {
    const trimmed = line.trim()
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue
    const tableMatch = trimmed.match(/^\[([^\]]+)\]$/)
    if (tableMatch) {
      fragmentSections.push({ table: tableMatch[1], entries: [] })
      continue
    }
    if (trimmed.includes("=") && fragmentSections.length > 0) {
      fragmentSections[fragmentSections.length - 1].entries.push(trimmed)
    }
  }

  let result = existing
  for (const section of fragmentSections) {
    const lines = result.split("\n")
    const header = `[${section.table}]`
    const headerIndex = lines.findIndex((line) => line.trim() === header)

    if (headerIndex === -1) {
      const addition = [header, ...section.entries].join("\n")
      result = result.trim().length > 0 ? `${result.trimEnd()}\n\n${addition}\n` : `${addition}\n`
      continue
    }

    let sectionEnd = lines.length
    for (let i = headerIndex + 1; i < lines.length; i++) {
      if (lines[i].trimStart().startsWith("[")) {
        sectionEnd = i
        break
      }
    }

    const additions: Array<string> = []
    for (const entry of section.entries) {
      const key = entry.slice(0, entry.indexOf("=")).trim()
      const keyPattern = new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*=`)
      const existingIndex = lines.findIndex((line, i) => i > headerIndex && i < sectionEnd && keyPattern.test(line))
      if (existingIndex === -1) {
        additions.push(entry)
      } else {
        lines[existingIndex] = entry
      }
    }
    lines.splice(headerIndex + 1, 0, ...additions.reverse())
    result = lines.join("\n")
  }

  return result
}

// The desktop harness injects global instructions from the session
// workspace's AGENTS.md (<main agent workDir>/AGENTS.md, truncated past
// 32 KB). The workspace path lives in <root>/config.json; fall back to the
// default location when the config is missing or unreadable.
const readDesktopWorkspaceDir = (rootDir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const fallback = p.join(process.env.HOME ?? "", "Documents", "kimi", "workspace")
    const configPath = p.join(rootDir, "config.json")
    if (!(yield* fs.exists(configPath))) return fallback
    const raw = yield* fs.readFileString(configPath)
    try {
      const workDir: unknown = JSON.parse(raw)?.agents?.entries?.main?.workDir
      return typeof workDir === "string" && workDir.trim().length > 0 ? workDir : fallback
    } catch {
      return fallback
    }
  })

// The Kimi desktop app runs a kimi-code kernel with its own conventions:
// the harness builds its skill index from <root>/skills, and the harness
// reads AGENTS.md from the session workspace (not from the kernel home).
// Custom agents are discovered (by kimi-code versions new enough to support
// them) from extra_agent_dirs in <root>/runtime/kimi-code/config.toml and
// from the generic ~/.agents/agents directory; the kernel vendored in the
// desktop app today predates custom agents, so both locations stay dormant
// until the app updates.
const syncKimiDesktop = (sourceDir: string, rootDir: string, modelMap?: Record<string, string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path

    // Agents land in two places: a dotai-managed directory registered through
    // extra_agent_dirs in the kernel config below, and the generic
    // ~/.agents/agents directory that kimi-code scans unconditionally (no
    // config needed), so discovery works however the desktop wires its home.
    const agentsDir = p.join(rootDir, "user", "agents")
    const genericAgentsDir = p.join(process.env.HOME ?? "", ".agents", "agents")
    yield* fs.makeDirectory(agentsDir, { recursive: true })
    yield* fs.makeDirectory(genericAgentsDir, { recursive: true })
    const agentFiles = yield* fs.readDirectory(p.join(sourceDir, "agents"))
    yield* Effect.forEach(
      agentFiles.filter((file) => file.endsWith(".md")),
      (file) =>
        Effect.gen(function*() {
          const content = yield* fs.readFileString(p.join(sourceDir, "agents", file))
          const transformed = transformAgent(content, "kimi-desktop", modelMap) as string
          yield* fs.writeFileString(p.join(agentsDir, file), transformed)
          yield* fs.writeFileString(p.join(genericAgentsDir, file), transformed)
        }),
      { concurrency: "unbounded" }
    )

    // Skills go to the harness skill directory as <name>/SKILL.md.
    yield* syncProviderSkills(sourceDir, rootDir, "kimi-desktop", modelMap)

    // Remove retired reviewers and skills from the desktop locations too.
    yield* removeRetiredProviderAssets(rootDir, "kimi-desktop", "user/agents")
    yield* removeRetiredProviderAssets(p.join(process.env.HOME ?? "", ".agents"), "kimi-desktop")

    // Global instructions land in the desktop session workspace: the harness
    // reads <workDir>/AGENTS.md and ignores the kernel home, so writing there
    // would be a dead copy.
    const workspaceDir = yield* readDesktopWorkspaceDir(rootDir)
    yield* fs.makeDirectory(workspaceDir, { recursive: true })
    yield* syncInstructions(sourceDir, workspaceDir, "AGENTS.md")

    // Register the extra dirs in the kernel config without touching any other
    // key — the file also holds credentials and provider settings.
    const configPath = p.join(rootDir, "runtime", "kimi-code", "config.toml")
    const existing = (yield* fs.exists(configPath)) ? yield* fs.readFileString(configPath) : ""
    const block = [
      DESKTOP_CONFIG_START,
      `extra_agent_dirs = [${escapeTomlString(agentsDir)}]`,
      `extra_skill_dirs = [${escapeTomlString(p.join(rootDir, "skills"))}]`,
      DESKTOP_CONFIG_END
    ].join("\n")
    let merged = upsertDesktopConfig(existing, block)

    // Apply canonical kernel settings (loop control, etc.) without touching
    // any other key in the config.
    const canonicalConfigPath = p.join(sourceDir, "kimi-desktop.toml")
    if (yield* fs.exists(canonicalConfigPath)) {
      merged = mergeTomlTables(merged, yield* fs.readFileString(canonicalConfigPath))
    }

    yield* fs.writeFileString(configPath, merged)
  })

const mergeCodexConfig = (targetDir: string, agents: Array<{ name: string; description: string }>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const configPath = p.join(targetDir, "config.toml")
    const existing = (yield* fs.exists(configPath)) ? yield* fs.readFileString(configPath) : ""
    const block = [
      CODEX_AGENTS_START,
      agents
        .sort((left, right) => left.name.localeCompare(right.name))
        .map((agent) => {
          return [
            `[agents.${agent.name}]`,
            `description = ${escapeTomlString(agent.description)}`,
            `config_file = "agents/${agent.name}.toml"`
          ].join("\n")
        })
        .join("\n\n"),
      CODEX_AGENTS_END
    ].join("\n")

    yield* fs.writeFileString(configPath, replaceManagedBlock(existing, CODEX_AGENTS_START, CODEX_AGENTS_END, block))
  })

export const loadProjectSettings = (projectDir: string, availableSkills: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const settingsPath = p.join(projectDir, ".context", "settings.json")
    const defaultSettings = { skills: [...availableSkills] }

    if (!(yield* fs.exists(settingsPath))) return defaultSettings

    const content = yield* fs.readFileString(settingsPath)
    return yield* Effect.try({
      try: () => {
        const decoded = Schema.decodeUnknownSync(ProjectSettingsFile)(content)
        const available = new Set(availableSkills)
        return {
          skills: decoded.skills.filter((skill) => available.has(skill))
        }
      },
      catch: () => defaultSettings
    })
  })

const writeProjectSettings = (projectDir: string, skills: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const contextDir = p.join(projectDir, ".context")
    yield* fs.makeDirectory(contextDir, { recursive: true })
    yield* fs.writeFileString(
      p.join(contextDir, "settings.json"),
      Schema.encodeUnknownSync(ProjectSettingsFile)({ skills: [...skills] })
    )
  })

const promptForSkills = (
  skills: ReadonlyArray<{ fileName: string; description: string }>,
  selectedSkills: ReadonlyArray<string>
) =>
  Prompt.run(
    Prompt.multiSelect({
      message: "Select project skills",
      choices: skills.map((skill) => ({
        title: skill.fileName.replace(/\.md$/, ""),
        value: skill.fileName,
        description: skill.description,
        selected: selectedSkills.includes(skill.fileName)
      }))
    })
  )

export const syncProject = (sourceDir: string, projectDir: string, selectedSkills: ReadonlyArray<string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const skills = yield* readCanonicalSkills(sourceDir, "project-skills")
    const selected = new Set(selectedSkills)
    const selectedEntries = skills.filter((skill) => selected.has(skill.fileName))
    const skillsDir = p.join(projectDir, ".context", "skills")
    const agentsPath = p.join(projectDir, "AGENTS.md")
    const existingAgents = (yield* fs.exists(agentsPath)) ? yield* fs.readFileString(agentsPath) : ""

    yield* fs.makeDirectory(skillsDir, { recursive: true })
    yield* writeProjectSettings(projectDir, selectedEntries.map((skill) => skill.fileName))

    yield* Effect.forEach(
      skills,
      (skill) => {
        const filePath = p.join(skillsDir, skill.fileName)
        return selected.has(skill.fileName)
          ? fs.writeFileString(filePath, stripFrontmatter(skill.content))
          : fs.remove(filePath, { force: true })
      },
      { concurrency: "unbounded" }
    )

    yield* fs.writeFileString(
      agentsPath,
      replaceManagedBlock(existingAgents, PROJECT_SKILLS_START, PROJECT_SKILLS_END, renderSkillsSection(selectedEntries))
    )

    return selectedEntries.map((skill) => skill.fileName)
  })

// Antigravity truncates each rule file at 24,000 bytes; chunks stay below that with room for frontmatter.
const ANTIGRAVITY_RULE_CHUNK_BYTES = 22_000
const ANTIGRAVITY_RULE_PREFIX = "dotai-"

/**
 * Splits instructions at top level `## ` sections into chunks under the cap, in order. A single section
 * larger than the cap is an error: splitting inside it would break its meaning silently.
 */
export const splitInstructions = (instructions: string, maxBytes: number) => {
  const sections = instructions.split(/\n(?=## )/)
  const chunks: Array<string> = []
  let current = ""
  for (const section of sections) {
    const piece = current === "" ? section : `\n${section}`
    if (Buffer.byteLength(section) > maxBytes) {
      throw new Error(`instructions section "${section.split("\n")[0]}" is ${Buffer.byteLength(section)} bytes, over the ${maxBytes} byte Antigravity rule cap`)
    }
    if (current !== "" && Buffer.byteLength(current + piece) > maxBytes) {
      chunks.push(current)
      current = section
    } else {
      current += piece
    }
  }
  if (current.trim() !== "") chunks.push(current)
  return chunks.map((chunk) => chunk.trim() + "\n")
}

const writeAntigravityRules = (sourceDir: string, configDir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const sourcePath = p.join(sourceDir, "instructions.md")
    if (!(yield* fs.exists(sourcePath))) return 0
    const chunks = splitInstructions(yield* fs.readFileString(sourcePath), ANTIGRAVITY_RULE_CHUNK_BYTES)
    const rulesDir = p.join(configDir, "rules")
    yield* fs.makeDirectory(rulesDir, { recursive: true })
    const names = chunks.map((_, index) => `${ANTIGRAVITY_RULE_PREFIX}instructions-${String(index + 1).padStart(2, "0")}.md`)
    // Files in rules/ load only when their frontmatter marks them always on.
    yield* Effect.forEach(
      chunks,
      (chunk, index) => fs.writeFileString(p.join(rulesDir, names[index]), `---\ntrigger: always_on\n---\n${chunk}`),
      { concurrency: "unbounded" }
    )
    const stale = (yield* fs.readDirectory(rulesDir)).filter((file) =>
      file.startsWith(ANTIGRAVITY_RULE_PREFIX) && !names.includes(file)
    )
    yield* Effect.forEach(stale, (file) => fs.remove(p.join(rulesDir, file), { force: true }), { discard: true })
    return chunks.length
  })

/** Local servers from the canonical OpenCode config, in Antigravity's mcp_config.json shape. */
const writeAntigravityMcp = (sourceDir: string, configDir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const sourcePath = p.join(sourceDir, "opencode.json")
    if (!(yield* fs.exists(sourcePath))) return [] as Array<string>
    const canonical = JSON.parse(yield* fs.readFileString(sourcePath)) as {
      mcp?: Record<string, { type?: string; command?: Array<string>; environment?: Record<string, string>; enabled?: boolean }>
    }
    const servers: Record<string, { command: string; args: Array<string>; env?: Record<string, string> }> = {}
    for (const [name, server] of Object.entries(canonical.mcp ?? {})) {
      // Remote OpenCode servers here speak legacy SSE, which Antigravity does not support.
      if (server.type !== "local" || server.enabled === false || !server.command?.length) continue
      const [command, ...args] = server.command
      servers[name] = { command, args, ...(server.environment ? { env: server.environment } : {}) }
    }
    const configPath = p.join(configDir, "mcp_config.json")
    const existing = (yield* fs.exists(configPath))
      ? JSON.parse((yield* fs.readFileString(configPath)).trim() || "{}") as { mcpServers?: Record<string, unknown> }
      : {}
    yield* fs.writeFileString(
      configPath,
      JSON.stringify({ ...existing, mcpServers: { ...existing.mcpServers, ...servers } }, null, 2) + "\n"
    )
    return Object.keys(servers).sort()
  })

/**
 * T3 Code points each Antigravity instance at a private GEMINI_HOME and links only its skill folders back
 * to ~/.gemini. Links the rules, agents, skills and MCP servers, so T3 sessions get the same setup. An entry
 * the profile already holds as a real file or folder is left alone unless it is an empty MCP config,
 * which the agent creates on first start.
 */
export const linkT3AntigravityProfiles = (profilesDir: string, configDir: string) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    if (!(yield* fs.exists(profilesDir))) return { linked: [] as Array<string>, skipped: [] as Array<string> }
    const linked: Array<string> = []
    const skipped: Array<string> = []
    for (const profile of yield* fs.readDirectory(profilesDir)) {
      const profileConfig = p.join(profilesDir, profile, "config")
      yield* fs.makeDirectory(profileConfig, { recursive: true })
      // T3 links skills itself when a session starts, but only to a folder that existed then; dotai
      // writes the same link so a profile created before ~/.gemini existed still gets skills.
      for (const entry of ["rules", "agents", "skills", "mcp_config.json"]) {
        const link = p.join(profileConfig, entry)
        const target = p.join(configDir, entry)
        const current = yield* fs.readLink(link).pipe(Effect.option)
        if (current._tag === "Some") {
          if (current.value === target) continue
          yield* fs.remove(link)
        } else if (yield* fs.exists(link)) {
          const isEmptyMcpConfig = entry === "mcp_config.json" &&
            Object.keys((JSON.parse((yield* fs.readFileString(link)).trim() || "{}") as { mcpServers?: object }).mcpServers ?? {}).length === 0
          if (!isEmptyMcpConfig) {
            skipped.push(link)
            continue
          }
          yield* fs.remove(link)
        }
        yield* fs.symlink(target, link)
        linked.push(link)
      }
    }
    return { linked, skipped }
  })

export const syncAntigravity = (
  sourceDir: string,
  geminiDir: string,
  profilesDir: string,
  modelMap?: Record<string, string>
) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    if (!(yield* fs.exists(geminiDir))) return undefined
    const configDir = p.join(geminiDir, "config")
    yield* writeAgents(sourceDir, p.join(configDir, "agents"), "antigravity", modelMap)
    yield* removeRetiredProviderAssets(configDir, "antigravity")
    yield* syncProviderSkills(sourceDir, configDir, "antigravity", modelMap)
    const ruleFiles = yield* writeAntigravityRules(sourceDir, configDir)
    const mcpServers = yield* writeAntigravityMcp(sourceDir, configDir)
    const profiles = yield* linkT3AntigravityProfiles(profilesDir, configDir)
    return { ruleFiles, mcpServers, profiles }
  })

export const syncTarget = (sourceDir: string, targetDir: string, target: Target, modelMap?: Record<string, string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path

    if (!(yield* fs.exists(targetDir))) return true

    const agentFiles = yield* fs.readDirectory(p.join(sourceDir, "agents"))
    if (target === "codex") {
      yield* fs.makeDirectory(p.join(targetDir, "agents"), { recursive: true })
      yield* syncProviderSkills(sourceDir, targetDir, target, modelMap)
      yield* syncInstructions(sourceDir, targetDir, "AGENTS.md", "instructions.codex.md")
      const agentEntries: Array<{ name: string; description: string }> = []

      yield* Effect.forEach(
        agentFiles.filter((file) => file.endsWith(".md")),
        (file) =>
          Effect.gen(function*() {
            const content = yield* fs.readFileString(p.join(sourceDir, "agents", file))
            const result = transformAgent(content, target, modelMap) as { description: string; developerInstructions: string }
            const name = file.replace(/\.md$/, "")
            agentEntries.push({ name, description: result.description })
            yield* fs.writeFileString(p.join(targetDir, "agents", `${name}.toml`), agentToToml(name, result.developerInstructions))
          }),
        { concurrency: "unbounded" }
      )

      yield* mergeCodexConfig(targetDir, agentEntries)
      yield* removeRetiredProviderAssets(targetDir, target)
      return false
    }

    if (target === "kimi-desktop") {
      yield* syncKimiDesktop(sourceDir, targetDir, modelMap)
      return false
    }

    yield* writeAgents(sourceDir, p.join(targetDir, "agents"), target, modelMap)

    // Cursor already loads global skills from ~/.claude/skills, so writing
    // them under ~/.cursor too would list every skill twice.
    if (target === "cursor") {
      yield* removeRetiredProviderAssets(targetDir, target, "agents", { skills: false })
      return false
    }

    yield* syncProviderSkills(sourceDir, targetDir, target, modelMap)
    if (target === "claude") {
      yield* syncInstructions(sourceDir, targetDir, "CLAUDE.md", "instructions.claude.md")
    }
    if (target === "kimi") {
      // Kimi Code reads global instructions from $KIMI_CODE_HOME/AGENTS.md
      yield* syncInstructions(sourceDir, targetDir, "AGENTS.md")
    }
    yield* removeRetiredProviderAssets(targetDir, target)

    return false
  })

// The Cursor SDK (which embedders like T3 Code run on) reads subagents only
// from <workspace>/.cursor/agents and rejects files that resolve outside the
// workspace, so ~/.cursor/agents and symlinks to it are invisible there.
export const syncCursorWorkspace = (sourceDir: string, workspaceDir: string, modelMap?: Record<string, string>) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path

    if (!(yield* fs.exists(workspaceDir))) return true

    const cursorDir = p.join(workspaceDir, ".cursor")
    const agentFiles = yield* writeAgents(sourceDir, p.join(cursorDir, "agents"), "cursor", modelMap)
    yield* removeRetiredProviderAssets(cursorDir, "cursor", "agents", { skills: false })

    const ignorePath = p.join(cursorDir, "agents", ".gitignore")
    const existing = (yield* fs.exists(ignorePath)) ? yield* fs.readFileString(ignorePath) : ""
    const block = [CURSOR_IGNORE_START, ".gitignore", ...agentFiles, CURSOR_IGNORE_END].join("\n")
    yield* fs.writeFileString(ignorePath, replaceManagedBlock(existing, CURSOR_IGNORE_START, CURSOR_IGNORE_END, block))
    return false
  })

export const syncConfig = (sourceDir: string, targetDir: string, target: Exclude<Target, "codex">) =>
  Effect.gen(function*() {
    const fs = yield* FileSystem.FileSystem
    const p = yield* Path.Path
    const configFile = configFiles[target]

    if (!configFile || !(yield* fs.exists(targetDir))) return true

    const sourcePath = p.join(sourceDir, configFile.source)
    if (!(yield* fs.exists(sourcePath))) return false

    const canonical = JSON.parse(yield* fs.readFileString(sourcePath)) as Record<string, any>
    const destPath = p.join(targetDir, configFile.target)

    if (!configFile.merge) {
      yield* fs.writeFileString(destPath, JSON.stringify(canonical, null, 2) + "\n")
      return false
    }

    const existing: Record<string, any> = (yield* fs.exists(destPath))
      ? JSON.parse(yield* fs.readFileString(destPath))
      : {}

    if (deepMerge(existing, canonical)) {
      yield* fs.writeFileString(destPath, JSON.stringify(existing, null, 2) + "\n")
    }

    return false
  })

const project = Command.make(
  "project",
  {
    home: Flag.directory("home").pipe(
      Flag.withDefault(defaultHome(realpathSync(process.execPath), import.meta.dir)),
      Flag.withDescription("Path to the dotai repo (resolved from the binary or script location)")
    )
  },
  ({ home }) =>
    Effect.gen(function*() {
      const projectDir = process.cwd()
      const skills = yield* readCanonicalSkills(`${home}/canonical`, "project-skills")
      const settings = yield* loadProjectSettings(projectDir, skills.map((skill) => skill.fileName))
      const selectedSkills = yield* promptForSkills(skills, settings.skills)
      const syncedSkills = yield* syncProject(`${home}/canonical`, projectDir, selectedSkills)

      yield* Console.log(
        `Updated ${projectDir}/AGENTS.md, ${projectDir}/.context/settings.json, and ${syncedSkills.length} skill file(s)`
      )
    })
)

const global = Command.make(
  "global",
  {
    target: Flag.choice("target", ["claude", "opencode", "codex", "kimi", "kimi-desktop", "cursor", "antigravity", "all"]).pipe(
      Flag.withDefault("all" as const),
      Flag.withDescription("Target to sync: claude, opencode, codex, kimi, kimi-desktop, cursor, antigravity, or all")
    ),
    home: Flag.directory("home").pipe(
      Flag.withDefault(defaultHome(realpathSync(process.execPath), import.meta.dir)),
      Flag.withDescription("Path to the dotai repo (resolved from the binary or script location)")
    )
  },
  ({ target, home }) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const p = yield* Path.Path
      const modelMap = yield* readModelMap(home)
      const targets: ReadonlyArray<Target> = target === "all" ? allTargets : [target]

      for (const currentTarget of targets) {
        if (currentTarget === "antigravity") {
          const result = yield* syncAntigravity(`${home}/canonical`, targetPaths.antigravity, t3AntigravityProfiles, modelMap)
          if (result === undefined) {
            yield* Console.log("Skipped antigravity (directory not found)")
            continue
          }
          yield* Console.log(
            `Synced antigravity agents, skills, ${result.ruleFiles} instruction rule file(s), and MCP servers ${result.mcpServers.join(", ")}`
          )
          for (const link of result.profiles.linked) yield* Console.log(`Linked T3 Antigravity profile entry ${link}`)
          for (const link of result.profiles.skipped) {
            yield* Console.log(`Left ${link} alone: it is the profile's own file or folder, not a dotai link`)
          }
          continue
        }
        const skipped = yield* syncTarget(`${home}/canonical`, targetPaths[currentTarget], currentTarget, modelMap)
        yield* Console.log(skipped ? `Skipped ${currentTarget} (directory not found)` : `Synced ${currentTarget} agents`)
        if (currentTarget === "cursor" && !skipped) {
          for (const workspace of yield* readCursorWorkspaces(home)) {
            const workspaceSkipped = yield* syncCursorWorkspace(`${home}/canonical`, workspace, modelMap)
            yield* Console.log(
              workspaceSkipped
                ? `Skipped cursor workspace ${workspace} (directory not found)`
                : `Synced cursor agents into ${workspace}/.cursor/agents`
            )
          }
        }
        if (
          (currentTarget === "codex" || currentTarget === "claude" || currentTarget === "kimi") &&
          !skipped &&
          (yield* fs.exists(p.join(home, "canonical", "instructions.md")))
        ) {
          yield* Console.log(`Synced ${currentTarget} instructions`)
        }
        if (currentTarget === "claude" || currentTarget === "opencode") {
          const configSkipped = yield* syncConfig(`${home}/canonical`, targetPaths[currentTarget], currentTarget)
          yield* Console.log(configSkipped ? `Skipped ${currentTarget} config (directory not found)` : `Synced ${currentTarget} config`)
        }
      }
    })
)

const models = Command.make(
  "models",
  {
    home: Flag.directory("home").pipe(
      Flag.withDefault(defaultHome(realpathSync(process.execPath), import.meta.dir)),
      Flag.withDescription("Path to the dotai repo")
    )
  },
  ({ home }) =>
    Effect.gen(function*() {
      const fs = yield* FileSystem.FileSystem
      const p = yield* Path.Path
      const mapperPath = p.join(home, "model-mapper.json")
      const found = yield* scanModels(`${home}/canonical`)
      const existing = (yield* fs.exists(mapperPath))
        ? JSON.parse(yield* fs.readFileString(mapperPath)) as Record<string, string>
        : {}

      const merged: Record<string, string> = {}
      for (const model of [...found].sort()) {
        merged[model] = existing[model] ?? model
      }

      yield* fs.writeFileString(mapperPath, JSON.stringify(merged, null, 2) + "\n")
      yield* Console.log(`Wrote ${mapperPath} with ${Object.keys(merged).length} model(s)`)
    })
)

const cli = Command.make("dotai").pipe(Command.withSubcommands([project, global, models]))

export const run = Command.run(cli, { version: "0.1.0" })
