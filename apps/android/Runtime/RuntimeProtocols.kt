package ai.openox.ox.runtime

object RuntimeProtocols {
    fun unsupported(name: String, version: Any, supported: List<Int>): String =
        "$name version $version is unsupported; this Ox supports ${supported.joinToString(", ")}. Update Ox or target a supported version."
}
