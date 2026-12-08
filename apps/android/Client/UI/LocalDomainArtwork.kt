package ai.openox.ox.client.ui

import androidx.compose.runtime.staticCompositionLocalOf

/** Artwork bundled for local domains, keyed by domain, as iOS EnvironmentValues.localDomainArtwork. */
val LocalDomainArtwork = staticCompositionLocalOf<Map<String, ByteArray>> { emptyMap() }
