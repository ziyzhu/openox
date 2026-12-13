plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.kotlin.serialization)
}

val repositoryRoot = rootProject.projectDir.resolve("../..")

fun configuredApplicationId(): String {
    val local = repositoryRoot.resolve("apps/ios/Local.xcconfig")
    val fromLocal = local.takeIf { it.isFile }?.readLines()
        ?.firstNotNullOfOrNull { Regex("""^\s*OX_BUNDLE_IDENTIFIER\s*=\s*(\S+)""").find(it)?.groupValues?.get(1) }
    if (fromLocal != null) return fromLocal
    val ci = repositoryRoot.resolve(".github/ci.json").readText()
    return Regex(""""iosBundleIdentifier"\s*:\s*"([^"]+)"""").find(ci)?.groupValues?.get(1)
        ?: error("Missing iosBundleIdentifier in .github/ci.json")
}

val releaseKeystore = providers.environmentVariable("OX_ANDROID_KEYSTORE").orNull

android {
    namespace = "ai.openox.ox"
    compileSdk {
        version = release(37) { minorApiLevel = 2 }
    }

    defaultConfig {
        applicationId = configuredApplicationId()
        minSdk = 29
        targetSdk = 37
        versionCode = 1
        versionName = "0.1.0"
    }

    signingConfigs {
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storePassword = providers.environmentVariable("OX_ANDROID_KEYSTORE_PASSWORD").get()
                keyAlias = providers.environmentVariable("OX_ANDROID_KEY_ALIAS").get()
                keyPassword = providers.environmentVariable("OX_ANDROID_KEY_PASSWORD").get()
            }
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.findByName("release")
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
        }
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    sourceSets.named("main") {
        manifest.srcFile("../AndroidManifest.xml")
        res.directories.apply {
            clear()
            add("../Resources")
        }
        kotlin.directories.apply {
            clear()
            addAll(listOf("Android", "Client", "Runtime", "Platform", "Diagnostics").map { "../$it" })
        }
    }

    sourceSets.named("test") { kotlin.srcDir(layout.buildDirectory.dir("generated/package-tests").get().asFile) }
    testOptions.unitTests.isReturnDefaultValues = true

    lint {
        warningsAsErrors = true
        abortOnError = true
        disable += setOf("GradleDependency", "NewerVersionAvailable", "AndroidGradlePluginVersion", "ObsoleteSdkInt")
    }
}

kotlin {
    compilerOptions {
        allWarningsAsErrors = true
    }
}

dependencies {
    implementation(platform(libs.compose.bom))
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.material3)
    implementation(libs.compose.material.icons)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.android)
    implementation(libs.okhttp)
    implementation(libs.play.review)
    implementation(libs.markdown.m3)
    implementation(libs.quickjs)
    implementation(libs.webkit)
    implementation(libs.browser)
    implementation(libs.androidx.sqlite.bundled)
    implementation(libs.androidx.work.runtime)
    implementation(libs.jgit)
    implementation(libs.mlkit.text)
    implementation(libs.mlkit.labels)
    implementation(libs.media3.transformer)
    implementation(libs.media3.effect)
    debugImplementation(libs.compose.ui.tooling)
    testImplementation(libs.junit)
}

abstract class AgentBundleTask : DefaultTask() {
    @get:InputFile
    abstract val harness: RegularFileProperty

    @get:InputFile
    abstract val prompts: RegularFileProperty

    @get:InputFile
    abstract val extraction: RegularFileProperty

    @get:InputFile
    abstract val providers: RegularFileProperty

    @get:InputFile
    abstract val validation: RegularFileProperty

    @get:InputFile
    abstract val harnessStorage: RegularFileProperty

    @get:InputFile
    abstract val runtime: RegularFileProperty

    @get:InputFile
    abstract val canvas: RegularFileProperty

    @get:InputFiles
    abstract val contracts: ConfigurableFileCollection

    @get:InputDirectory
    abstract val serviceBundle: DirectoryProperty

    @get:InputFile
    abstract val localizations: RegularFileProperty

    @get:InputFile
    abstract val providerSchema: RegularFileProperty

    @get:InputFile
    abstract val publicSuffixList: RegularFileProperty

    @get:InputFile
    abstract val guidance: RegularFileProperty

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun copy() {
        val target = output.get().asFile.resolve("agent").apply { mkdirs() }
        localizations.get().asFile.copyTo(target.resolve("Localizable.xcstrings"), overwrite = true)
        providerSchema.get().asFile.copyTo(target.resolve("provider-definition.schema.json"), overwrite = true)
        publicSuffixList.get().asFile.copyTo(target.resolve("public_suffix_list.dat"), overwrite = true)
        val literal = Regex("standardServiceActions: JSONValue = \\{\\s*let data = Data\\((\".*?(?<!\\\\)\")\\.utf8\\)", RegexOption.DOT_MATCHES_ALL)
            .find(guidance.get().asFile.readText())?.groupValues?.get(1) ?: error("ModelGuidance.generated.swift has no standardServiceActions")
        val decoded = groovy.json.JsonSlurper().parseText("[" + literal.replace(Regex("\\\\u\\{([0-9a-fA-F]{4})\\}"), "\\\\u$1") + "]") as List<*>
        target.resolve("standard-service-actions.json").writeText(decoded.single() as String)
        harness.get().asFile.copyTo(target.resolve("harness.js"), overwrite = true)
        harnessStorage.get().asFile.copyTo(target.resolve("harness-storage.js"), overwrite = true)
        prompts.get().asFile.copyTo(target.resolve("prompts.js"), overwrite = true)
        extraction.get().asFile.copyTo(target.resolve("web-extraction.js"), overwrite = true)
        providers.get().asFile.copyTo(target.resolve("providers.json"), overwrite = true)
        validation.get().asFile.copyTo(target.resolve("service-validation.js"), overwrite = true)
        runtime.get().asFile.copyTo(target.resolve("service-runtime.js"), overwrite = true)
        canvas.get().asFile.copyTo(target.resolve("canvas-sdk.js"), overwrite = true)
        contracts.forEach { file -> file.copyTo(target.resolve("contracts/${file.parentFile.name}.json"), overwrite = true) }
        val bundle = output.get().asFile.resolve("services").apply { deleteRecursively() }
        val source = serviceBundle.get().asFile
        listOf("skills", "web", "ios", "mcp").forEach { name -> source.resolve(name).takeIf { it.isDirectory }?.copyRecursively(bundle.resolve(name), overwrite = true) }
        source.resolve("repository.json").copyTo(bundle.resolve("repository.json"), overwrite = true)
        bundle.resolve("index.txt").writeText(bundle.walkTopDown().filter { it.isFile }.map { it.relativeTo(bundle).invariantSeparatorsPath }.sorted().joinToString("\n"))
    }
}

val agentBundle = tasks.register<AgentBundleTask>("agentBundle") {
    harness.set(rootProject.layout.projectDirectory.file("../shared/Resources/PiDurable.bundle/harness.js"))
    harnessStorage.set(rootProject.layout.projectDirectory.file("../shared/Resources/PiDurable.bundle/harness-storage.js"))
    prompts.set(rootProject.layout.projectDirectory.file("../shared/Resources/PiDurable.bundle/prompts.js"))
    extraction.set(rootProject.layout.projectDirectory.file("../shared/Resources/PiDurable.bundle/web-extraction.js"))
    providers.set(rootProject.layout.projectDirectory.file("../shared/Runtime/ModelProviders/providers.json"))
    validation.set(rootProject.layout.projectDirectory.file("../shared/Resources/PiDurable.bundle/service-validation.js"))
    runtime.set(rootProject.layout.projectDirectory.file("../shared/Runtime/Services/Web/ServiceActionRuntime.js"))
    canvas.set(rootProject.layout.projectDirectory.file("../shared/Runtime/Canvas/CanvasSDK.js"))
    serviceBundle.set(rootProject.layout.projectDirectory.dir("../shared/Resources/OxServices.bundle"))
    localizations.set(rootProject.layout.projectDirectory.file("../shared/Resources/Localizations/Localizable.xcstrings"))
    providerSchema.set(rootProject.layout.projectDirectory.file("../shared/Runtime/ModelProviders/provider-definition.schema.json"))
    guidance.set(rootProject.layout.projectDirectory.file("../shared/Runtime/Agent/ModelGuidance.generated.swift"))
    publicSuffixList.set(rootProject.layout.projectDirectory.file("../shared/Resources/PublicSuffixList.bundle/public_suffix_list.dat"))
    contracts.from(listOf("fs", "web", "conversation", "service", "repository", "user", "skill", "secret", "provider", "vision").map { rootProject.layout.projectDirectory.file("../../packages/agent/src/functions/$it/contracts.json") })
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(agentBundle, AgentBundleTask::output)
    }
}

abstract class LocalizedStringsTask : DefaultTask() {
    @get:InputFile
    abstract val strings: RegularFileProperty

    @get:InputFile
    abstract val catalog: RegularFileProperty

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun generate() {
        val entries = groovy.json.JsonSlurper().parse(catalog.get().asFile).let { (it as Map<*, *>)["strings"] as Map<*, *> }
        fun translation(key: String, locale: String): String? =
            (((((entries[key] as? Map<*, *>)?.get("localizations") as? Map<*, *>)?.get(locale) as? Map<*, *>)?.get("stringUnit") as? Map<*, *>)?.get("value") as? String)
        val source = strings.get().asFile.readText()
        val pattern = Regex("""<string name="([^"]+)"([^>]*)>(.*?)</string>""", RegexOption.DOT_MATCHES_ALL)
        val decode = { text: String -> text.replace("\\'", "'").replace("\\\"", "\"").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&") }
        val encode = { text: String -> text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace("'", "\\'").replace("\"", "\\\"") }
        LOCALES.forEach { (locale, folder) ->
            val lines = pattern.findAll(source).mapNotNull { match ->
                val (name, attributes, value) = match.destructured
                if ("translatable=\"false\"" in attributes) return@mapNotNull null
                val android = decode(value)
                val ios = PLACEHOLDER.replace(android) { if (it.groupValues[2] == "d") "%lld" else "%@" }
                val translated = translation(ios, locale) ?: return@mapNotNull null
                var index = 0
                val arguments = PLACEHOLDER.findAll(android).map { it.value }.toList()
                val restored = IOS_PLACEHOLDER.replace(translated) { arguments.getOrNull(index++) ?: it.value }
                if (index != arguments.size) return@mapNotNull null
                "    <string name=\"$name\">${encode(restored)}</string>"
            }.toList()
            output.get().asFile.resolve(folder).apply { mkdirs() }.resolve("strings.xml")
                .writeText("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n<resources>\n${lines.joinToString("\n")}\n</resources>\n")
        }
    }

    private companion object {
        val LOCALES = mapOf("zh-Hans" to "values-b+zh+Hans")
        val PLACEHOLDER = Regex("""%(\d+)\$([sd])""")
        val IOS_PLACEHOLDER = Regex("""%(?:\d+\$)?(?:lld|ld|d|@)""")
    }
}

val localizedStrings = tasks.register<LocalizedStringsTask>("localizedStrings") {
    strings.set(rootProject.layout.projectDirectory.file("Resources/values/strings.xml"))
    catalog.set(rootProject.layout.projectDirectory.file("../shared/Resources/Localizations/Localizable.xcstrings"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.res?.addGeneratedSourceDirectory(localizedStrings, LocalizedStringsTask::output)
    }
}

abstract class PeleBundleTask : DefaultTask() {
    @get:InputFile
    abstract val script: RegularFileProperty

    @get:OutputDirectory
    abstract val output: DirectoryProperty

    @TaskAction
    fun copy() {
        script.get().asFile.copyTo(output.get().asFile.resolve("pele/pele.js"), overwrite = true)
    }
}

val peleBundle = tasks.register<PeleBundleTask>("peleBundle") {
    script.set(rootProject.layout.projectDirectory.file("../ios/Resources/Pele.bundle/pele.js"))
}

androidComponents {
    onVariants { variant ->
        variant.sources.assets?.addGeneratedSourceDirectory(peleBundle, PeleBundleTask::output)
    }
}

val packageTests = tasks.register<Sync>("packageTests") {
    from("../Android/Tests") { include("*.kt.source"); rename { it.removeSuffix(".source") } }
    into(layout.buildDirectory.dir("generated/package-tests"))
}
tasks.matching { it.name.contains("DebugUnitTest") && it.name != "testDebugUnitTest" }.configureEach { dependsOn(packageTests) }
