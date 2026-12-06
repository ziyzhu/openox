package ai.openox.ox.runtime.vm

/**
 * One ox.* namespace, as iOS OxFunction: its function names, whose input and output contracts ship in the shared
 * agent/contracts bundle, and whose calls the execution dispatches by namespace.
 */
open class OxFunction(val namespace: String, val names: List<String>) {
    operator fun contains(name: String) = name in names
}
