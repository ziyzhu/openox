import Foundation

extension ServiceManager {
    convenience init() {
        self.init(nativeServices: MacNativeServiceCatalog())
    }
}
