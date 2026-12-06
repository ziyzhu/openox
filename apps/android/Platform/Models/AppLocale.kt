package ai.openox.ox.platform.models

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.app.LocaleManager
import android.content.Context
import android.os.Build
import android.os.LocaleList
import java.util.Locale
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class AppLocale private constructor(context: Context) {
    private val localeManager: LocaleManager? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) context.getSystemService(LocaleManager::class.java) else null

    enum class Language(val raw: String) {
        System("system"), English("en"), SimplifiedChinese("zh-Hans");

        val displayName: String get() = when (this) {
            System -> "System"
            English -> "English"
            SimplifiedChinese -> "简体中文"
        }
    }

    private val file = AppStoragePaths(context).settings
    private var settings = runCatching { AppSettings.load(file) }.getOrDefault(AppSettings())

    init {
        OxLog.info("appLocale.ready", "language" to language.raw, "locale" to locale.toLanguageTag())
    }

    val language: Language get() = Language.entries.firstOrNull { it.raw == settings.language } ?: Language.System

    @Synchronized
    fun setLanguage(language: Language) {
        val stored = if (file.exists()) AppSettings.load(file) else AppSettings()
        if (stored != settings) throw IllegalStateException("app settings changed externally")
        if (language.raw == settings.language) return
        val next = settings.copy(language = language.raw)
        next.save(file)
        settings = next
        applyToInterface()
        OxLog.info("appLocale.language", "value" to language.raw)
    }

    fun applyToInterface() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val manager = localeManager ?: return
        val wanted = if (language == Language.System) LocaleList.getEmptyLocaleList() else LocaleList.forLanguageTags(language.raw)
        if (manager.applicationLocales != wanted) manager.applicationLocales = wanted
    }

    val locale: Locale get() = if (language == Language.System) systemLocale() else Locale.forLanguageTag(language.raw)

    private fun systemLocale(): Locale = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        localeManager?.systemLocales?.get(0) ?: Locale.getDefault()
    } else {
        Locale.getDefault()
    }

    fun serviceLocale(region: String): String? {
        if (language == Language.System && region == AppRegion.CHINA) return "zh-Hans"
        val code = locale.language.takeIf { it.isNotEmpty() && it != "en" } ?: return null
        return if (code == "zh") "zh-Hans" else locale.toLanguageTag()
    }

    val responseLanguage: JsonElement
        get() {
            val resolved = locale
            val code = resolved.language.takeIf { it.isNotEmpty() && it != "en" } ?: return JsonNull
            return buildJsonObject {
                put("identifier", resolved.toLanguageTag())
                put("name", resolved.getDisplayName(Locale.ENGLISH))
            }
        }

    companion object {
        @Volatile
        private var instance: AppLocale? = null

        fun get(context: Context): AppLocale = instance ?: synchronized(this) { instance ?: AppLocale(context.applicationContext).also { instance = it } }

        /** The resolved interface locale, or the JVM default before the app has started. */
        val resolvedLocale: Locale get() = instance?.locale ?: Locale.getDefault()
    }
}

/** Runtime strings from the shared iOS string catalog, matching iOS L10n. */
object L10n {
    @Volatile
    private var catalog: Map<String, Map<String, String>> = emptyMap()

    fun install(context: Context) {
        val loaded = runCatching {
            val root = context.assets.open("agent/Localizable.xcstrings").bufferedReader().use { Json.parseToJsonElement(it.readText()) } as JsonObject
            (root["strings"] as? JsonObject).orEmpty().mapValues { (_, entry) ->
                ((entry as? JsonObject)?.get("localizations") as? JsonObject).orEmpty().mapNotNull { (locale, value) ->
                    val text = (((value as? JsonObject)?.get("stringUnit") as? JsonObject)?.get("value") as? JsonPrimitive)?.contentOrNull
                    text?.let { locale to it }
                }.toMap()
            }.filterValues { it.isNotEmpty() }
        }.onFailure { OxLog.error("l10n.catalog.failed", "error" to it.message) }.getOrDefault(emptyMap())
        catalog = loaded
        OxLog.info("l10n.catalog.loaded", "strings" to loaded.size)
    }

    fun string(value: String, locale: Locale = AppLocale.resolvedLocale): String {
        val translations = catalog[value] ?: return value
        val tag = locale.toLanguageTag()
        val chinese = if (locale.language == "zh" && locale.script != "Hant" && locale.country !in setOf("TW", "HK", "MO")) translations["zh-Hans"] else null
        return translations[tag] ?: chinese
            ?: translations[locale.language] ?: value
    }
}
