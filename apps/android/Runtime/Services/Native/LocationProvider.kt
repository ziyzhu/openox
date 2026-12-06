package ai.openox.ox.runtime.services.native

import ai.openox.ox.diagnostics.OxLog
import ai.openox.ox.platform.models.ISODate
import android.annotation.SuppressLint
import android.content.Context
import android.location.Location
import android.location.LocationManager
import android.os.CancellationSignal
import java.time.Instant
import java.util.TimeZone
import kotlin.coroutines.resume
import kotlin.math.max
import kotlin.math.roundToLong
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A city-level location fix, rounded to 0.05° and cached for 30 s, as iOS LocationProvider. */
class LocationProvider(private val context: Context) {
    class LocationError(message: String) : Exception(message)

    private var cached: Location? = null

    suspend fun current(): JsonObject {
        val fix = currentFix()
        val latitude = approximate(fix.latitude)
        val longitude = approximate(fix.longitude)
        val address = MapProvider(context).reverse(fix.latitude, fix.longitude)
        return buildJsonObject {
            put("city", address?.locality)
            put("region", address?.adminArea)
            put("displayName", listOfNotNull(address?.locality, address?.adminArea).joinToString(", ").ifEmpty { null })
            put("country", address?.countryName)
            put("countryCode", address?.countryCode)
            put("latitude", latitude)
            put("longitude", longitude)
            put("accuracy", "approximate")
            put("authorizationAccuracy", "reduced")
            put("horizontalAccuracyMeters", max(PRECISION_METERS, fix.accuracy.toDouble()).roundToLong().toDouble())
            put("capturedAt", ISODate.string(Instant.ofEpochMilli(fix.time)))
            put("timezone", TimeZone.getDefault().id)
        }
    }

    @SuppressLint("MissingPermission")
    suspend fun currentFix(): Location {
        cached?.takeIf { System.currentTimeMillis() - it.time <= CACHE_MS }?.let { return it }
        if (NativePermission.Location.request(context) != NativePermissionState.Granted) {
            throw LocationError("Location access is off for Ox. Ask the user to allow it in Settings › Apps › Ox › Permissions › Location, then try again.")
        }
        val manager = context.getSystemService(LocationManager::class.java) ?: throw LocationError("Couldn't determine the user's location: location services are unavailable")
        val provider = listOf(LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER).firstOrNull { manager.isProviderEnabled(it) }
            ?: throw LocationError("Couldn't determine the user's location: location services are off")
        val fix = (if (android.os.Build.VERSION.SDK_INT >= 30) withTimeoutOrNull(FIX_TIMEOUT_MS) {
            suspendCancellableCoroutine<Location?> { continuation ->
                val signal = CancellationSignal()
                continuation.invokeOnCancellation { signal.cancel() }
                manager.getCurrentLocation(provider, signal, context.mainExecutor) { continuation.resume(it) }
            }
        } else null) ?: manager.getLastKnownLocation(provider) ?: throw LocationError("Couldn't determine the user's location before the request timed out. Ask them to try again somewhere with a clearer GPS or network signal.")
        cached = fix
        OxLog.info("location.fix", "provider" to provider)
        return fix
    }

    private fun approximate(value: Double) = java.math.BigDecimal(Math.round(value / STEP) * STEP).setScale(2, java.math.RoundingMode.HALF_UP).toDouble()

    private companion object {
        const val CACHE_MS = 30_000L
        const val STEP = 0.05
        const val PRECISION_METERS = 5_000.0
        const val FIX_TIMEOUT_MS = 12_000L
    }
}
