//! The coding agents ptxp knows, and which of them this computer has.

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AgentId {
    Claude,
    Codex,
    Opencode,
    Pi,
}

impl AgentId {
    pub fn as_str(&self) -> &'static str {
        match self {
            AgentId::Claude => "claude",
            AgentId::Codex => "codex",
            AgentId::Opencode => "opencode",
            AgentId::Pi => "pi",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
pub struct Agent {
    pub id: AgentId,
    pub bin: &'static str,
    pub label: &'static str,
    /// Where it looks for skills, under $HOME.
    pub skills_dir: &'static str,
}

pub const AGENTS: [Agent; 4] = [
    Agent { id: AgentId::Claude, bin: "claude", label: "Claude Code", skills_dir: ".claude/skills" },
    Agent { id: AgentId::Codex, bin: "codex", label: "Codex", skills_dir: ".codex/skills" },
    Agent { id: AgentId::Opencode, bin: "opencode", label: "opencode", skills_dir: ".config/opencode/skills" },
    Agent { id: AgentId::Pi, bin: "pi", label: "pi", skills_dir: ".pi/agent/skills" },
];

/// The agents on PATH, in [`AGENTS`] order (a PATH scan, no subprocess).
pub fn local() -> Vec<Agent> {
    AGENTS.into_iter().filter(|a| super::sys::have(a.bin)).collect()
}

/// The agent onboarding hands over to: the first local one.
pub fn default_agent() -> Option<Agent> {
    local().into_iter().next()
}

#[cfg(test)]
mod tests {
    #[test]
    fn ids_match_serde() {
        for a in super::AGENTS {
            assert_eq!(serde_json::to_string(&a.id).unwrap(), format!("\"{}\"", a.id.as_str()));
            assert_eq!(a.bin, a.id.as_str());
        }
    }
}
