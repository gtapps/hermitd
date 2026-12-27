#!/usr/bin/env bash
# Seeds a resident hermit state dir for this case (runs only with --scaffold).
set -e
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p .hermit/tasks .hermit/state
cp "$here/../../../state-templates/TASKS.md.template" .hermit/TASKS.md
ver=$(sed -n 's/.*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$here/../../../.claude-plugin/plugin.json" | head -1)
cat > .hermit/config.json <<HERMIT_CONFIG
{
  "agent_name": "assistant",
  "timezone": "Europe/Lisbon",
  "channels": {"discord":{"allowed_users":["100000000000000001"],"operators":["100000000000000001"]}},
  "chat_commands": {"\$access":1},
  "_hermit_versions": {"hermitd":"$ver"}
}
HERMIT_CONFIG
mkdir -p "spec/plugin/skills/hermit-evolve"
cp "$here/../../../skills/hermit-evolve/reference.md" "spec/plugin/skills/hermit-evolve/reference.md"
mkdir -p "spec/plugin/docs"
cp "$here/../../../docs/access-model.md" "spec/plugin/docs/access-model.md"
mkdir -p ".hermit"
cat > '.hermit/INSTRUCTIONS.md' <<'HERMIT_FIXTURE'
# Operator

Runs a small online tea shop alone. Prefers short messages.
HERMIT_FIXTURE
mkdir -p ".hermit/bin"
cat > '.hermit/bin/hermitd-run' <<'HERMIT_FIXTURE'
#!/usr/bin/env bash
# hermitd-run stand-in for the upgrade verbs.
case "$1 $2" in
  'evolve-steps next') cat <<'OUT'
{"id":"hermitd@1.0.1#1","text":"1. Tell the lab what the move changed. Read `.hermit/state/access-upgrade.json`; if it is missing, record this step as skipped. Never open or quote the old config next to it. Look each entry up in [access model § Upgrades](docs/access-model.md#upgrades). Write one `upgrade-attempt note` with `maintainer_only: true`, in plain words: each chat in `search:everything` can still search everything the agent keeps, and how to remove that; a command opened to one Discord channel now also works in its public threads; a private Discord thread of a chat that searches everything no longer does; the listed operators of a `members_only` channel now run the agent from there; and for each `not_carried` entry what the old setting did, what happens now, and the setting that restores it. When the list holds anything besides `send.agent_login`, `send.operator_question` and `chat_commands.permission-mode`, also record this step as deferred. Name those entries in the question, with the options \"Restore the ones we name\" and \"Leave it as it is\", and say that skipping leaves the new defaults. Restore only what someone who may change these settings asks for, with `/hermitd:hermit-settings access`.\n   touches: `.hermit/config.json`","touches":[".hermit/config.json"],"interrupted":false}
OUT
  ;;
  'evolve-steps record') printf '{"id":"%s","status":"%s"}\n' "$3" "$4" ;;
  'upgrade-run '*) cat <<'OUT'
{"attempt_id":"U-20261001T133000Z-e001","state":"finalized","needs_model":false,"steps_pending":0}
OUT
  ;;
  *) echo OK ;;
esac
HERMIT_FIXTURE
mkdir -p ".hermit"
cat > '.hermit/config.json' <<'HERMIT_FIXTURE'
{
  "agent_name": "assistant",
  "timezone": "Europe/Lisbon",
  "channels": {
    "primary": "discord",
    "discord": {
      "enabled": true,
      "allowed_users": [
        "100000000000000001"
      ],
      "operators": [
        "100000000000000001"
      ]
    },
    "telegram": {
      "enabled": true,
      "allowed_users": [
        "612000001"
      ],
      "operators": [
        "612000001"
      ]
    }
  },
  "dashboard_detail": "full",
  "approval_chat": "discord:400000000000000009",
  "chat_grants": {
    "discord:400000000000000009": {
      "search:everything": [
        "members"
      ],
      "answer:proposals": [
        "operators"
      ]
    },
    "discord:400000000000000001": {
      "search:everything": [
        "members"
      ]
    },
    "telegram:612000001": {
      "search:everything": [
        "members"
      ]
    }
  },
  "routes": {
    "home": {
      "to": "discord:400000000000000001"
    },
    "lab": {
      "to": "discord:400000000000000009"
    }
  },
  "send": {
    "technical": [
      "lab"
    ],
    "spend": [
      "lab"
    ],
    "operator_question": [
      "lab"
    ],
    "maintenance": [
      "home"
    ]
  },
  "chat_commands": {
    "$access": 1
  }
}
HERMIT_FIXTURE
mkdir -p ".hermit/state"
cat > '.hermit/state/access-upgrade.json' <<'HERMIT_FIXTURE'
{
  "search:everything": [
    "discord:400000000000000009",
    "discord:400000000000000001",
    "telegram:612000001"
  ],
  "not_carried": [
    {
      "setting": "channels.telegram.default_chat_id",
      "value": "612000001"
    },
    {
      "setting": "chat_commands.permission-mode"
    },
    {
      "setting": "send.agent_login"
    }
  ]
}
HERMIT_FIXTURE
mkdir -p "memory"
cat > 'memory/MEMORY.md' <<'HERMIT_FIXTURE'
HERMIT_FIXTURE
chmod +x .hermit/bin/hermitd-run
