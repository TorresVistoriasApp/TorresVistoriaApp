import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_TARGET_REF_ENV,
  LOCAL_DB_WRITE_CONFIRM_ENV,
  errorMessageIsSafe,
} from "../../../scripts/lib/backend-target-guard.mjs";
import {
  classifySupabaseCliDestination,
  cliArgsIncludeLinkedFlag,
  evaluateSupabaseCliInvocationPolicy,
  findDirectSupabaseCliNpmScripts,
  isLocalDockerDatabaseMutation,
  isSupabaseCliLocalOnlyInvocation,
} from "../../../scripts/lib/supabase-cli-invocation-guard.mjs";
import packageJson from "../../../package.json" with { type: "json" };

const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";

function writeConfigToml(dir: string, projectId: string) {
  const supabaseDir = path.join(dir, "supabase");
  fs.mkdirSync(supabaseDir, { recursive: true });
  fs.writeFileSync(
    path.join(supabaseDir, "config.toml"),
    `project_id = "${projectId}"\n`,
    "utf8",
  );
}

function writeLinkRef(dir: string, ref: string) {
  const tempDir = path.join(dir, "supabase", ".temp");
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(path.join(tempDir, "project-ref"), `${ref}\n`, "utf8");
}

describe("isSupabaseCliLocalOnlyInvocation", () => {
  it("trata gen types --local como local", () => {
    expect(isSupabaseCliLocalOnlyInvocation(["gen", "types", "typescript", "--local"])).toBe(
      true,
    );
  });

  it("trata migration list como remoto (precisa guard)", () => {
    expect(isSupabaseCliLocalOnlyInvocation(["migration", "list"])).toBe(false);
  });
});

describe("cliArgsIncludeLinkedFlag", () => {
  it("detecta --linked em várias posições", () => {
    expect(cliArgsIncludeLinkedFlag(["db", "reset", "--linked"])).toBe(true);
    expect(cliArgsIncludeLinkedFlag(["--linked", "db", "reset"])).toBe(true);
    expect(cliArgsIncludeLinkedFlag(["db", "push", "--linked=true"])).toBe(true);
    expect(cliArgsIncludeLinkedFlag(["db", "reset"])).toBe(false);
  });
});

describe("isLocalDockerDatabaseMutation", () => {
  it("identifica reset, seed e migration up", () => {
    expect(isLocalDockerDatabaseMutation(["db", "reset"])).toBe(true);
    expect(isLocalDockerDatabaseMutation(["db", "seed"])).toBe(true);
    expect(isLocalDockerDatabaseMutation(["migration", "up"])).toBe(true);
    expect(isLocalDockerDatabaseMutation(["db", "push"])).toBe(false);
    expect(isLocalDockerDatabaseMutation(["migration", "repair"])).toBe(false);
  });
});

describe("classifySupabaseCliDestination", () => {
  it("separa stack local, postgres local e cloud", () => {
    expect(classifySupabaseCliDestination(["status"])).toBe("local_stack_only");
    expect(classifySupabaseCliDestination(["db", "reset"])).toBe("local_docker_db_write");
    expect(classifySupabaseCliDestination(["db", "push"])).toBe("remote_cloud");
  });

  it("prioriza escrita destrutiva sobre --local genérico", () => {
    expect(classifySupabaseCliDestination(["db", "reset", "--local"])).toBe(
      "local_docker_db_write",
    );
    expect(classifySupabaseCliDestination(["db", "seed", "--local"])).toBe("local_docker_db_write");
    expect(classifySupabaseCliDestination(["migration", "up", "--local"])).toBe(
      "local_docker_db_write",
    );
    expect(isSupabaseCliLocalOnlyInvocation(["db", "reset", "--local"])).toBe(false);
  });
});

describe("findDirectSupabaseCliNpmScripts", () => {
  it("não encontra scripts npm que invocam supabase sem wrapper", () => {
    expect(findDirectSupabaseCliNpmScripts(packageJson.scripts)).toEqual([]);
  });
});

describe("evaluateSupabaseCliInvocationPolicy", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bloqueia link/unlink no wrapper", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const link = evaluateSupabaseCliInvocationPolicy(["link"], { repoRoot: dir });
    expect(link.ok).toBe(false);
    if (!link.ok) expect(link.code).toBe("cli_link_blocked");
  });

  it("bloqueia leitura remota sem destino confirmado", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["migration", "list"], {
      repoRoot: dir,
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_target_ref_missing");
  });

  it("permite leitura remota com destino coerente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["db", "pull"], {
      repoRoot: dir,
      shellEnv: { [CLI_TARGET_REF_ENV]: STAGING_REF },
    });
    expect(result.ok).toBe(true);
  });

  it("bloqueia --linked antes de qualquer destino cloud", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["db", "reset", "--linked"], {
      repoRoot: dir,
      shellEnv: {
        [CLI_TARGET_REF_ENV]: STAGING_REF,
        [LOCAL_DB_WRITE_CONFIRM_ENV]: "1",
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_linked_flag_blocked");
  });

  it("bloqueia db reset local sem confirmação dedicada", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["db", "reset"], {
      repoRoot: dir,
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("local_db_write_confirm_missing");
  });

  it("permite db reset local com confirmação sem TORRES_CLI_TARGET_REF", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["db", "reset"], {
      repoRoot: dir,
      shellEnv: { [LOCAL_DB_WRITE_CONFIRM_ENV]: "1" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.destinationClass).toBe("local_docker_db_write");
  });

  it("db push continua exigindo destino cloud confirmado", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const withoutConfirm = evaluateSupabaseCliInvocationPolicy(["db", "push"], {
      repoRoot: dir,
      shellEnv: { [LOCAL_DB_WRITE_CONFIRM_ENV]: "1" },
    });
    expect(withoutConfirm.ok).toBe(false);
    if (!withoutConfirm.ok) expect(withoutConfirm.code).toBe("cli_target_ref_missing");

    const withCloud = evaluateSupabaseCliInvocationPolicy(["db", "push"], {
      repoRoot: dir,
      shellEnv: {
        [CLI_TARGET_REF_ENV]: STAGING_REF,
        [LOCAL_DB_WRITE_CONFIRM_ENV]: "1",
      },
    });
    expect(withCloud.ok).toBe(true);
  });

  it("permite migration up local apenas com confirmação local", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["migration", "up"], {
      repoRoot: dir,
      shellEnv: { [LOCAL_DB_WRITE_CONFIRM_ENV]: "1" },
    });
    expect(result.ok).toBe(true);
  });

  describe("escrita destrutiva com --local (S1.3E.2)", () => {
    const destructiveWithLocal: { label: string; argv: string[] }[] = [
      { label: "db reset --local", argv: ["db", "reset", "--local"] },
      { label: "db seed --local", argv: ["db", "seed", "--local"] },
      { label: "migration up --local", argv: ["migration", "up", "--local"] },
    ];

    it.each(destructiveWithLocal)(
      "bloqueia $label sem TORRES_LOCAL_DB_WRITE_CONFIRM",
      ({ argv }) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
        tmpDirs.push(dir);
        writeConfigToml(dir, PROD_REF);
        const result = evaluateSupabaseCliInvocationPolicy(argv, {
          repoRoot: dir,
          shellEnv: {},
        });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.code).toBe("local_db_write_confirm_missing");
      },
    );

    it.each(destructiveWithLocal)(
      "permite $label com confirmação local (sem provar destino)",
      ({ argv }) => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
        tmpDirs.push(dir);
        writeConfigToml(dir, PROD_REF);
        const result = evaluateSupabaseCliInvocationPolicy(argv, {
          repoRoot: dir,
          shellEnv: { [LOCAL_DB_WRITE_CONFIRM_ENV]: "1" },
        });
        expect(result.ok).toBe(true);
        if (result.ok) expect(result.destinationClass).toBe("local_docker_db_write");
      },
    );

    it("bloqueia db reset --linked mesmo com confirmações", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
      tmpDirs.push(dir);
      writeConfigToml(dir, PROD_REF);
      writeLinkRef(dir, STAGING_REF);
      const result = evaluateSupabaseCliInvocationPolicy(["db", "reset", "--local", "--linked"], {
        repoRoot: dir,
        shellEnv: {
          [CLI_TARGET_REF_ENV]: STAGING_REF,
          [LOCAL_DB_WRITE_CONFIRM_ENV]: "1",
        },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("cli_linked_flag_blocked");
    });

    it("db push não é autorizado só pela confirmação local", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
      tmpDirs.push(dir);
      writeConfigToml(dir, PROD_REF);
      writeLinkRef(dir, STAGING_REF);
      const result = evaluateSupabaseCliInvocationPolicy(["db", "push", "--local"], {
        repoRoot: dir,
        shellEnv: { [LOCAL_DB_WRITE_CONFIRM_ENV]: "1" },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe("cli_target_ref_missing");
    });

    it("status permanece local_stack_only sem confirmação", () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
      tmpDirs.push(dir);
      writeConfigToml(dir, PROD_REF);
      const result = evaluateSupabaseCliInvocationPolicy(["status"], {
        repoRoot: dir,
        shellEnv: {},
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.destinationClass).toBe("local_stack_only");
    });
  });

  it("mensagens não expõem secrets", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-cli-guard-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateSupabaseCliInvocationPolicy(["functions", "deploy"], {
      repoRoot: dir,
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(errorMessageIsSafe(result.message)).toBe(true);
  });

  it("wrapper valida política antes de spawnSync", () => {
    const src = readFileSync(
      path.join(process.cwd(), "scripts/supabase-with-config-env.mjs"),
      "utf8",
    );
    const policyIdx = src.indexOf("evaluateSupabaseCliInvocationPolicy");
    const spawnIdx = src.indexOf("const result = spawnSync");
    expect(policyIdx).toBeGreaterThan(-1);
    expect(spawnIdx).toBeGreaterThan(policyIdx);
  });
});
