# Reviewing a Homey app

Run the review from the app directory. The CLI validates the app at the
`publish` level before preparing an AI review against the Homey App Store
guidelines. Only the official review checks for overlap with other store apps.

## Check which files the reviewer selects

All review modes send the review prompt, selected source files, images and
app-specific instructions to OpenAI or Anthropic. Check your organization's
policies before sharing code. A dry run lets you inspect the selection without
a provider key or login.

```sh
HOMEY_AI_REVIEW_DRY_RUN=1 homey app review --verbose
```

Check the selected files and images before sharing. The reviewer applies rules
only from `.gitignore` and `.homeyignore` at the app root. It supports a subset
of Git's pattern syntax. A nested `.gitignore` won't exclude files from review.
Add exclusions at the app root and repeat the preview to verify them.

The preview flags skipped credential files and files where the reviewer redacted
potential secrets. A live review sends the paths of skipped credential files
to the provider, even if an ignore rule matches them. Their contents are excluded.
Ignore files themselves can also reveal paths when selected for review.

The preview stops before calling the model and exits with code 1. Look for
`HOMEY_AI_REVIEW_DRY_RUN is set` to distinguish a completed preview from a
validation error. Using `--verbose` alone sends the review.

Put app-specific guidance in `.homeyreview.md` at the app root. The reviewer
applies the same ignore rules, file size limits and redaction as for source files.
It includes nonblank guidance once and keeps App Store rules in effect.

## Choose a review mode

The examples below use the default checks for a new app. For an app already
in the store, add `--type update` to any review command. This changes which
rules apply, including how the reviewer assesses permissions.

### API key

Set `OPENAI_API_KEY` and run `homey app review` for the default OpenAI model.
For Anthropic, set `ANTHROPIC_API_KEY` and pass `--model anthropic/<model>`.
Run `homey app review --help` to check the default model for your installed CLI.
The provider bills the API account associated with your key.

### ChatGPT via Codex

Install [Codex CLI](https://developers.openai.com/codex/cli/) 0.179.0 or later
and sign in with ChatGPT. Reviews count toward Codex usage limits.

```sh
codex login
homey app review --auth codex
```

Codex uses your configured model by default. To choose another model available
to your account, pass `--model openai/<model>`. Your local Codex configuration
and managed policies apply.

Homey requires an isolated, temporary thread with no tools or workspace access.
If sign-in or isolation fails, the review stops without falling back to an API key.
Homey forwards proxy settings and the certificate bundle paths in
`CODEX_CA_CERTIFICATE` and `SSL_CERT_FILE`. Relative paths resolve from the
directory where you run Homey.

### Claude plan via Claude Code

Install the unmodified [Claude Code CLI](https://code.claude.com/docs/en/cli-reference)
on your PATH and sign in directly with Anthropic. Reviews
[count toward your plan limits](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).
If your organization enables [usage credits](https://support.claude.com/en/articles/12005970-manage-usage-credits-for-team-and-seat-based-enterprise-plans),
reviews can incur charges after your included usage runs out.

```sh
claude auth login
homey app review --auth claude
```

Omit `--model` for Claude Code's default in restricted mode or choose a model
with `--model anthropic/sonnet`. Homey leaves [authentication](https://code.claude.com/docs/en/legal-and-compliance)
to Claude Code. It checks for a first-party Claude plan login and does not
forward provider keys or fall back to API authentication.

Homey runs Claude Code in a temporary directory with safe and restricted modes,
built-in and MCP tools disabled, and session persistence off. Before sending
app content, Homey checks the active session's plan, permission mode, tool
restrictions and MCP server list. The review stops if these checks fail.
Claude Code reports the exact tool list only after receiving input. At that
point Homey stops the review if any tool other than structured output is available.

Admin policies and managed hooks can still apply. An exclusive
[managed MCP configuration](https://code.claude.com/docs/en/managed-mcp) prevents
startup. Relative `CLAUDE_CONFIG_DIR` paths resolve from the directory where you
run Homey. The CLI honors `CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK=1`.

## Reading the result

Use `--json` for a machine-readable review. A rejection exits with code 1.
Press Ctrl+C to stop waiting and exit with code 130. The provider may still
process a request it already received.
