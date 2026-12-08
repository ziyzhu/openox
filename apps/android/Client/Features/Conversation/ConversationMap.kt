package ai.openox.ox.client.features.conversation

import ai.openox.ox.diagnostics.OxLog
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.net.toUri
import java.net.URI
import kotlin.math.PI
import kotlin.math.ln
import kotlin.math.tan
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** The places and routes in a ```map fence, validated as iOS ConversationMap. */
@Serializable
data class ConversationMap(val markers: List<Marker>, private val routes: List<Route>? = null) {
    @Serializable
    data class Marker(
        val latitude: Double,
        val longitude: Double,
        val label: String? = null,
        val placeID: String? = null,
        val detail: Detail? = null,
    ) {
        @Serializable
        data class Detail(val title: String? = null, val description: String? = null, val address: String? = null, val url: String? = null) {
            val website: String?
                get() {
                    val parsed = url?.let { runCatching { URI(it) }.getOrNull() } ?: return null
                    return url.takeIf { parsed.scheme == "https" && !parsed.host.isNullOrEmpty() && parsed.userInfo == null }
                }

            val isValid: Boolean get() = listOf(title, description, address, url).all { (it?.length ?: 0) <= 2_000 }
        }

        val title: String get() = detail?.title ?: label ?: "Place"

        val isValid: Boolean
            get() = latitude.isFinite() && longitude.isFinite() && latitude in -90.0..90.0 && longitude in -180.0..180.0 &&
                (label?.length ?: 0) <= 200 && (placeID?.length ?: 0) <= 200 && (detail?.isValid ?: true)
    }

    @Serializable
    data class Route(val from: Int, val to: Int, private val transport: Transport? = null) {
        @Serializable
        enum class Transport(val navigationMode: String) {
            @SerialName("automobile") Automobile("d"),
            @SerialName("walking") Walking("w"),
            @SerialName("cycling") Cycling("b"),
        }

        val mode: Transport get() = transport ?: Transport.Automobile

        fun isValid(markerCount: Int): Boolean = from != to && from in 0 until markerCount && to in 0 until markerCount
    }

    val legs: List<Route> get() = routes.orEmpty()

    val defaultTransports: Map<Int, Route.Transport> get() = legs.withIndex().associate { it.index to it.value.mode }

    val summary: String
        get() = if (legs.size == 1) title(legs[0]) else if (markers.size == 1) markers[0].title else "${markers.size} places"

    val caption: String
        get() = if (markers.size == 1) markers[0].detail?.address ?: "Map" else markers.joinToString(" · ") { it.title }

    fun title(route: Route): String = "${markers[route.from].title} → ${markers[route.to].title}"

    companion object {
        const val MAXIMUM_ROUTES = 5
        private val json = Json { ignoreUnknownKeys = true }

        fun decode(source: String): ConversationMap? {
            if (source.toByteArray().size > 65_536) return null
            val map = runCatching { json.decodeFromString(serializer(), source) }.getOrNull() ?: return null
            if (map.markers.size !in 1..50 || !map.markers.all { it.isValid } || map.legs.size > MAXIMUM_ROUTES) return null
            if (!map.legs.all { it.isValid(map.markers.size) }) return null
            return map
        }

        /** Web Mercator x and y in 0..1 for a coordinate, as MKMapPoint. */
        fun project(latitude: Double, longitude: Double): Pair<Double, Double> {
            val x = (longitude + 180) / 360
            val radians = latitude.coerceIn(-85.0, 85.0) * PI / 180
            val y = (1 - ln(tan(radians) + 1 / kotlin.math.cos(radians)) / PI) / 2
            return x to y
        }
    }
}

/**
 * Routes between places, as iOS ConversationMapDirections. Android has no on-device routing (see MapProvider.route), so
 * every leg resolves to Unavailable and directions open in the user's maps app.
 */
object ConversationMapDirections {
    sealed interface Outcome {
        data object Unavailable : Outcome
    }

    fun outcomes(map: ConversationMap): Map<Int, Outcome> = map.legs.indices.associateWith { Outcome.Unavailable }

    fun openInMaps(context: Context, route: ConversationMap.Route, transport: ConversationMap.Route.Transport, map: ConversationMap) {
        val destination = map.markers[route.to]
        val opened = start(context, "google.navigation:q=${destination.latitude},${destination.longitude}&mode=${transport.navigationMode}".toUri())
            || start(context, "geo:0,0?q=${destination.latitude},${destination.longitude}(${Uri.encode(destination.title)})".toUri())
        OxLog.info("ConversationMap.directions", "opened" to opened, "transport" to transport.name.lowercase())
    }

    internal fun start(context: Context, uri: Uri): Boolean = try {
        context.startActivity(Intent(Intent.ACTION_VIEW, uri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}

/** Opens a place in the user's maps app, as iOS ConversationMapPlaces. */
object ConversationMapPlaces {
    fun openInMaps(context: Context, marker: ConversationMap.Marker) {
        val opened = ConversationMapDirections.start(context, "geo:${marker.latitude},${marker.longitude}?q=${marker.latitude},${marker.longitude}(${Uri.encode(marker.title)})".toUri())
        OxLog.info("ConversationMap.openInMaps", "opened" to opened, "apple" to false)
    }
}
