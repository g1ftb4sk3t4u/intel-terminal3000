"""Initial INTEL FUSION dashboards."""

PRESETS = [
    ("overview", "INTEL FUSION Overview", []),
    ("routers", "Router Watch", ["router", "routeros", "junos", "ios xe", "sr os", "fortios", "vyos"]),
    ("backhaul", "Microwave and Wireless Backhaul Watch", ["microwave", "backhaul", "cambium", "ubiquiti", "airfiber", "mimosa", "siklu", "ceragon", "aviat", "dragonwave", "siae"]),
    ("windows", "Windows Watch", ["windows", "active directory", "microsoft exchange", "powershell", "entra", "msrc"]),
    ("linux", "Linux Watch", ["linux", "ubuntu", "debian", "red hat", "kernel", "systemd", "openssh"]),
    ("isp", "ISP Watch", ["isp", "telecom", "wisp", "cisco", "juniper", "mikrotik", "nokia", "broadband", "mpls", "pppoe"]),
    ("bgp", "BGP/RPKI/DNS Intelligence", ["bgp", "rpki", "dns", "dnssec", "route leak", "as26077", "routing snapshot"]),
    ("ot", "OT/SCADA and Utilities", ["scada", "plc", "siemens", "ics", "industrial control", "utilities", "critical infrastructure"]),
    ("geopolitical", "Geopolitical Cyber Warfare", ["espionage", "nation-state", "apt", "state-sponsored", "cyber warfare", "sanctions", "hacktivist"]),
    ("ransomware", "Ransomware and Major Breaches", ["ransomware", "data breach", "data theft", "extortion", "leak site"]),
    ("supply-chain", "Software Supply Chain", ["supply chain", "dependency", "package registry", "npm", "pypi", "malicious package", "sbom"]),
    ("ai", "AI Security", ["ai security", "llm", "prompt injection", "model poisoning", "ai agent", "model extraction", "mcp server"]),
    ("as26077", "AMG/Nextlink/AS26077", ["amg technology investment group", "nextlink internet", "as26077", "nextlink"]),
]

WIDGETS = {
    "ticker": "News ticker", "alerts": "Emergency alerts", "delta": "Intelligence deltas",
    "vulnerabilities": "Vulnerability table", "advisories": "Vendor advisories",
    "trends": "Trend graph", "map": "Country mentions", "iocs": "Published IOCs",
    "health": "Source health",
}
