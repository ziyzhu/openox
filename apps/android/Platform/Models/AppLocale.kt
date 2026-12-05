package ai.openox.ox.platform.models

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.content.Context
import java.util.Locale
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

class AppLocale private constructor(context: Context) {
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
        OxLog.info("appLocale.language", "value" to language.raw)
    }

    val locale: Locale get() = if (language == Language.System) Locale.getDefault() else Locale.forLanguageTag(language.raw)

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
    }
}
