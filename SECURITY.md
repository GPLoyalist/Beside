# Security reporting

This developer preview is not a security audit or a hardened release. Browser engine, model-provider and dependency vulnerabilities may affect it independently of Beside's own code.

Do not put API keys, tokens, authentication URLs containing secrets, private profile data, passwords, conversation content or personal screenshots in public issues. Use synthetic reproductions where possible. Include the source revision, platform, affected component, impact and minimal reproduction without secrets.

Use the repository's private vulnerability-reporting channel if one is enabled. If no private channel is available, open a minimal public issue asking for a private contact without publishing sensitive details. No response-time or supported-version guarantee is currently offered.

Keep native OS/browser consent and policy checks enabled while investigating. A local CLI is privileged within its selected browser instance; access to the same user account and runtime control material is security-sensitive. Model requests transmit submitted material to the selected provider. Explicit file/tab submission should be treated accordingly.
