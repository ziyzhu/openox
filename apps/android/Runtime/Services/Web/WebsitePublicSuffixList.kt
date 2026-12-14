package ai.openox.ox.runtime.services.web

import java.net.IDN

/** Registrable-domain lookup from the bundled Public Suffix List, as iOS WebsitePublicSuffixList. */
class WebsitePublicSuffixList(text: String) {
    private val rules: Set<String> = text.lineSequence().mapNotNull { line ->
        val rule = line.substringBefore("//").trim()
        if (rule.isEmpty()) return@mapNotNull null
        if (rule.all { it.code < 128 }) return@mapNotNull rule
        val marker = if (rule.startsWith("*.")) "*." else if (rule.startsWith("!")) "!" else ""
        runCatching { marker + IDN.toASCII(rule.drop(marker.length), IDN.ALLOW_UNASSIGNED).lowercase() }.getOrNull()
    }.toSet()

    /** The registrable domain (eTLD+1) for [hostname], or null for a public suffix itself. */
    fun effectiveTLDPlusOne(hostname: String): String? {
        val labels = hostname.split(".")
        if (labels.any { it.isEmpty() }) return null
        var suffixCount = 1
        for (index in labels.indices) {
            val suffix = labels.drop(index).joinToString(".")
            if ("!$suffix" in rules) return suffix
            val wildcard = "*." + labels.drop(index + 1).joinToString(".")
            if (suffix in rules || wildcard in rules) suffixCount = maxOf(suffixCount, labels.size - index)
        }
        if (labels.size <= suffixCount) return null
        return labels.takeLast(suffixCount + 1).joinToString(".")
    }

    companion object {
        @Volatile private var loaded: WebsitePublicSuffixList? = null

        fun install(assets: android.content.res.AssetManager) {
            if (loaded == null) loaded = WebsitePublicSuffixList(assets.open("agent/public_suffix_list.dat").bufferedReader().use { it.readText() })
        }

        val bundled: WebsitePublicSuffixList? get() = loaded
    }
}
