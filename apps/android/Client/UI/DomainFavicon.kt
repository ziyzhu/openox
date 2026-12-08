package ai.openox.ox.client.ui

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.compose.animation.Crossfade
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** A domain's favicon with a globe fallback, as iOS DomainFavicon. */
@Composable
fun DomainFavicon(domain: String, size: Dp, overrideURL: String? = null) {
    val localArtwork = LocalDomainArtwork.current
    val loadFavicon = LocalLoadFavicon.current
    val url = overrideURL ?: "https://$domain/favicon.ico"
    val local = remember(localArtwork, domain) { localArtwork[domain]?.let { BitmapFactory.decodeByteArray(it, 0, it.size) } }
    var loaded by remember(url) { mutableStateOf(decodedFavicons.get(url)) }
    LaunchedEffect(url, local) {
        if (local != null || loaded != null) return@LaunchedEffect
        val image = loadFavicon(url)?.let { withContext(Dispatchers.Default) { BitmapFactory.decodeByteArray(it, 0, it.size) } } ?: return@LaunchedEffect
        decodedFavicons.put(url, image)
        loaded = image
    }
    Box(Modifier.size(size).clip(RoundedCornerShape(3.dp)).clearAndSetSemantics {}) {
        Crossfade(local ?: loaded, animationSpec = tween(150), label = "favicon") { image ->
            if (image != null) Image(image.asImageBitmap(), null, contentScale = ContentScale.Fit, modifier = Modifier.size(size))
            else Icon(Icons.Outlined.Language, null, tint = LocalOxColors.current.muted, modifier = Modifier.size(size).padding(2.dp))
        }
    }
}

private val decodedFavicons = LruCache<String, Bitmap>(128)

/** Fetches favicon bytes for a URL, as iOS EnvironmentValues.loadFavicon. */
val LocalLoadFavicon = staticCompositionLocalOf<suspend (String) -> ByteArray?> { { null } }
