package ai.openox.ox.platform.models

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.runtime.storage.AppStoragePaths
import android.app.LocaleManager
import android.content.Context
import android.os.Build
import android.os.LocaleList
import java.util.Locale
import kotlinx.serialization.json.JsonElement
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
    }
}
