"""Feed bounded, pinned Git blobs to a tool-disabled Codex session."""

import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
CODEX_VERSION = b"codex-cli 0.166.0"
MODEL = "gpt-6.2-sol"
SOURCE_BUDGET = 500_000
FILE_BUDGET = 96_000
REPORT_BUDGET = 96_000
TEXT_TYPES = {
    ".bash", ".cjs", ".conf", ".go", ".graphql", ".html", ".ini", ".java",
    ".js", ".json", ".jsx", ".kt", ".mjs", ".php", ".prisma", ".ps1", ".py",
    ".rb", ".rs", ".sh", ".sql", ".svelte", ".tf", ".toml", ".ts", ".tsx",
    ".vue", ".xml", ".yaml", ".yml",
}
SENSITIVE_NAMES = re.compile(r"(credentials?|secrets?|private[_-]?key)\.(json|toml|ya?ml)$")


class ReviewSetupError(ValueError):
    """A fixed setup error that can be shown in CI logs."""


def git(*args):
    return subprocess.check_output(
        ["git", "--no-replace-objects", *args], stderr=subprocess.DEVNULL, timeout=30
    )


def source_priority(path):
    if path.startswith((".github/", ".neander/")) or path.endswith(".sql"):
        return 0
    if re.search(r"(^|[/._-])(api|server|auth|session|middleware|routes?|jobs?|"
                 r"webhooks?|workers?|db|actions)([/._-]|$)", path):
        return 0
    if path.startswith(("tests/", "scripts/")) or path.endswith((".test.ts", ".spec.ts")):
        return 2
    return 1


def source_snapshot(commit):
    entries = []
    omitted = []
    for row in git("ls-tree", "-rlz", commit).split(b"\0"):
        if not row:
            continue
        metadata, raw_path = row.split(b"\t", 1)
        mode, kind, object_id, size = metadata.decode("ascii").split()
        path = raw_path.decode("utf-8", errors="replace")
        filename = Path(path).name.lower()
        suffix = Path(filename).suffix
        if mode not in {"100644", "100755"} or kind != "blob":
            omitted.append((path, "non-regular entry"))
        elif (filename.startswith(".env") or SENSITIVE_NAMES.fullmatch(filename)
              or suffix in {".pem", ".p12", ".key", ".jks"}):
            omitted.append((path, "credential-like filename"))
        elif (filename in {"pnpm-lock.yaml", "package-lock.json", "yarn.lock", "composer.lock"}
              or path.startswith(("drizzle/meta/", "vendor/", "node_modules/"))
              or not (suffix in TEXT_TYPES
                      or filename.startswith(("dockerfile", "containerfile"))
                      or filename in {"makefile", "procfile"})):
            omitted.append((path, "asset, generated metadata, lockfile or unsupported type"))
        else:
            entries.append((source_priority(path), path, object_id, int(size)))

    supplied = {}
    remaining = SOURCE_BUDGET
    for _, path, object_id, size in sorted(entries):
        header = f"\n\nFile {json.dumps(path)} (starts at line 1)\n"
        if size > FILE_BUDGET or size + len(header.encode()) > remaining:
            omitted.append((path, "input size limit"))
            continue
        body = git("cat-file", "blob", object_id)
        try:
            source = body.decode("utf-8")
        except UnicodeDecodeError:
            omitted.append((path, "unsupported text encoding"))
            continue
        if "\0" in source:
            omitted.append((path, "binary content"))
            continue
        supplied[path] = header + source
        remaining -= len(body) + len(header.encode())
    return supplied, omitted


def private_directory(directory):
    directory.mkdir(mode=0o700, exist_ok=True)
    mode = directory.lstat()
    if not stat.S_ISDIR(mode.st_mode) or mode.st_uid != os.getuid() or mode.st_mode & 0o077:
        raise ReviewSetupError("CI runner report storage must be private and runner-owned.")


def run_review(scratch, codex_home, prompt):
    home = scratch / "home"
    home.mkdir(mode=0o700)
    environment = {
        "CODEX_HOME": str(codex_home), "HOME": str(home), "LANG": "C.UTF-8",
        "PATH": os.environ["PATH"], "TMPDIR": str(scratch),
    }
    options = {"cwd": scratch, "env": environment, "stderr": subprocess.DEVNULL}
    version = subprocess.check_output(["codex", "--version"], timeout=15, **options)
    if version.strip() != CODEX_VERSION:
        raise ReviewSetupError("CI runner must provide the pinned Codex CLI.")
    subprocess.run(["codex", "login", "status"], stdout=subprocess.DEVNULL,
                   timeout=15, check=True, **options)
    output = scratch / "report.md"
    subprocess.run(
        ["codex", "exec", "--ephemeral", "--ignore-user-config", "--ignore-rules",
         "--strict-config", "--skip-git-repo-check", "--sandbox", "read-only",
         "--color", "never", "--model", MODEL,
         "-c", 'model_reasoning_effort="high"', "-c", 'approval_policy="never"',
         "-c", 'forced_login_method="chatgpt"', "-c", 'web_search="disabled"',
         "-c", "mcp_servers={}", "-c", "project_doc_max_bytes=0",
         "-c", "feedback.enabled=false", "-c", f"log_dir={json.dumps(str(scratch / 'logs'))}",
         "--disable", "shell_tool", "--disable", "shell_snapshot", "--disable", "view_image",
         "--disable", "apps", "--disable", "remote_plugin", "--disable", "hooks",
         "--disable", "multi_agent", "--disable", "multi_agent_v2", "--disable", "code_mode",
         "--disable", "computer_use", "--disable", "image_generation",
         "--output-last-message", str(output), "-"],
        input=prompt.encode(), stdout=subprocess.DEVNULL, timeout=840, check=True, **options
    )
    with output.open("rb") as report:
        result = report.read(REPORT_BUDGET + 1)
    if len(result) > REPORT_BUDGET or not result.strip():
        raise ReviewSetupError("Codex did not return a complete, bounded report.")
    return result.decode("utf-8")


def main():
    repo = os.environ["GITHUB_REPOSITORY"]
    commit = os.environ["GITHUB_SHA"]
    run = os.environ["GITHUB_RUN_ID"]
    attempt = os.environ["GITHUB_RUN_ATTEMPT"]
    if (not re.fullmatch(r"neanderhq/[A-Za-z0-9][A-Za-z0-9_.-]*", repo)
            or not re.fullmatch(r"[0-9a-f]{40}", commit)
            or not re.fullmatch(r"[0-9]+", run) or not re.fullmatch(r"[0-9]+", attempt)
            or git("rev-parse", "HEAD").strip() != commit.encode()):
        raise ReviewSetupError("The checkout does not match the pinned repository event.")
    codex_home = Path(os.environ["CODEX_HOME"]).resolve(strict=True)
    reports = codex_home / "clone-security-reports"
    destination = reports / repo.split("/", 1)[1]
    for directory in (codex_home, reports, destination):
        private_directory(directory)
    supplied, omitted = source_snapshot(commit)
    if not supplied:
        raise ReviewSetupError("The pinned commit did not supply source evidence.")
    title = f"# Static security review of {repo} at {commit}\n\n"
    scope = (
        f"Supplied {len(supplied)} files and omitted {len(omitted)} tracked entries. "
        "Live CodeQL, dependency and secret-scanning results were unavailable to this review.\n\n"
    )
    prompt = (HERE / "instructions.md").read_text(encoding="utf-8") + "\n\n" + title + scope
    prompt += "The static source evidence begins below." + "".join(supplied.values())
    with tempfile.TemporaryDirectory(prefix="clone-security-", dir=os.environ["RUNNER_TEMP"]) as temp:
        result = run_review(Path(temp), codex_home, prompt)
    coverage = "\n\n## Evidence supplied by the harness\n\n"
    coverage += "".join(f"- {json.dumps(path)}\n" for path in supplied)
    coverage += "\n## Tracked entries omitted by the harness\n\n"
    coverage += "".join(f"- {json.dumps(path)} ({why})\n" for path, why in sorted(omitted)) or "None.\n"
    # Publish atomically to a private runner-local path. The run attempt is unique.
    with tempfile.NamedTemporaryFile(dir=destination, mode="w", encoding="utf-8",
                                     delete=False) as report:
        draft = Path(report.name)
        try:
            report.write(title + scope + result + coverage)
            report.close()
            draft.replace(destination / f"{run}-{attempt}-{commit}.md")
        finally:
            draft.unlink(missing_ok=True)
    print("Static review complete. The report is available to authorized runner operators.")


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except ReviewSetupError as error:
        sys.exit(f"Static review incomplete. {error}")
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        sys.exit("Static review incomplete. Check the pinned checkout, CI runner login and private report storage.")
