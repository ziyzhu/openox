package ai.openox.ox.platform.models

import ai.openox.ox.BuildConfig

/**
 * App identity values derived from the build's application ID, as iOS AppConfiguration reads them from Info.plist.
 * Android has no app groups or iCloud containers; the package itself is the shared container.
 */
object AppConfiguration {
    val applicationIdentifier: String = BuildConfig.APPLICATION_ID
    val keychainService: String = "$applicationIdentifier.llm"
    val websiteDataNamespace: String = "$applicationIdentifier.web-profile"
    const val AGENT_SKILL_TYPE_IDENTIFIER = "ai.openox.agent-skill"
    const val CONVERSATION_TYPE_IDENTIFIER = "ai.openox.conversation"
    const val SERVICE_TYPE_IDENTIFIER = "ai.openox.service"
}
