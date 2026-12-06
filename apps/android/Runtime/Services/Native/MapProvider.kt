package ai.openox.ox.runtime.services.native

import android.content.Context
import android.content.Intent
import android.location.Address
import android.location.Geocoder
import android.net.Uri
import androidx.core.net.toUri
import java.util.Locale
import kotlin.coroutines.resume
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Address resolution and handing places to a maps app, as iOS MapProvider. Android's on-device Geocoder resolves
 * addresses; nearby search and routing need a maps service and report unavailable.
 */
class MapProvider(private val context: Context) {
    class MapError(message: String) : Exception(message)

    suspend fun resolve(query: String, limit: Int): JsonArray {
        val clean = query(query)
        if (!Geocoder.isPresent()) throw MapError("Maps is unavailable: this device has no geocoder")
        val geocoder = Geocoder(context, Locale.getDefault())
        val results = if (android.os.Build.VERSION.SDK_INT >= 33) suspendCancellableCoroutine<List<Address>> { continuation ->
            geocoder.getFromLocationName(clean, limit.coerceIn(1, 10), object : Geocoder.GeocodeListener {
                override fun onGeocode(addresses: MutableList<Address>) = continuation.resume(addresses)
                override fun onError(errorMessage: String?) = continuation.resume(emptyList())
            })
        } else kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            @Suppress("DEPRECATION")
            runCatching { geocoder.getFromLocationName(clean, limit.coerceIn(1, 10)) }.getOrNull().orEmpty()
        }
        return JsonArray(results.map(::place))
    }

    suspend fun reverse(latitude: Double, longitude: Double): Address? {
        if (!Geocoder.isPresent()) return null
        val geocoder = Geocoder(context, Locale.getDefault())
        if (android.os.Build.VERSION.SDK_INT < 33) return kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
            @Suppress("DEPRECATION")
            runCatching { geocoder.getFromLocation(latitude, longitude, 1) }.getOrNull()?.firstOrNull()
        }
        return suspendCancellableCoroutine { continuation ->
            geocoder.getFromLocation(latitude, longitude, 1, object : Geocoder.GeocodeListener {
                override fun onGeocode(addresses: MutableList<Address>) = continuation.resume(addresses.firstOrNull())
                override fun onError(errorMessage: String?) = continuation.resume(null)
            })
        }
    }

    fun searchNearby(): Nothing = throw MapError("Maps is unavailable: nearby search needs Apple Maps, which Android doesn't have. Use ox.web.search with the city from ios:location:current instead.")

    fun route(): Nothing = throw MapError("Maps is unavailable: on-device routing isn't available on Android. Use ios:location:openInMaps with directionsMode to open directions in the user's maps app.")

    /** Opens a resolved place ("lat,lng" or an address) in the user's maps app, as iOS MapProvider.openInMaps. */
    fun openInMaps(placeID: String, directionsMode: String?): JsonObject {
        val place = placeID.trim().takeIf { it.isNotEmpty() && it.length <= 200 } ?: throw MapError("Couldn't use Maps: 'placeID' must be a resolved place")
        val mode = directionsMode?.let { modeOf(it) }
        val uri: Uri = if (mode != null) "google.navigation:q=${Uri.encode(place)}&mode=$mode".toUri() else "geo:0,0?q=${Uri.encode(place)}".toUri()
        val intent = Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        val opened = runCatching { context.startActivity(intent) }.recoverCatching {
            context.startActivity(Intent(Intent.ACTION_VIEW, "geo:0,0?q=${Uri.encode(place)}".toUri()).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        }.isSuccess
        return buildJsonObject { put("opened", opened) }
    }

    private fun modeOf(value: String) = when (value.trim().lowercase()) {
        "automobile", "driving" -> "d"
        "walking" -> "w"
        "cycling" -> "b"
        "transit" -> "transit"
        else -> throw MapError("Couldn't use Maps: 'directionsMode' must be automobile, walking, transit, or cycling")
    }

    private fun query(value: String): String {
        val clean = value.trim()
        if (clean.isEmpty()) throw MapError("Couldn't use Maps: 'query' is required")
        if (clean.length > 200) throw MapError("Couldn't use Maps: 'query' must be at most 200 characters")
        return clean
    }

    private fun place(address: Address) = buildJsonObject {
        val latitude = Math.round(address.latitude * 1e6) / 1e6
        val longitude = Math.round(address.longitude * 1e6) / 1e6
        put("id", "$latitude,$longitude")
        put("name", address.featureName)
        put("category", null as String?)
        put("address", (0..address.maxAddressLineIndex).mapNotNull(address::getAddressLine).joinToString(", ").ifEmpty { null })
        put("city", address.locality)
        put("country", address.countryName)
        put("countryCode", address.countryCode)
        put("latitude", latitude)
        put("longitude", longitude)
        put("distanceMeters", null as Double?)
        put("timezone", null as String?)
        put("phone", address.phone)
        put("url", address.url)
    }
}
