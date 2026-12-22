// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "APNW",
    products: [.library(name: "APNW", targets: ["APNW"])],
    dependencies: [.package(url: "https://github.com/twodayslate/gateway-swift.git", revision: "c163de8cb8fd45a33b0c4191647542e7b05aee1e")],
    targets: [
        .target(name: "APNW", dependencies: [.product(name: "SwiftGateway", package: "gateway-swift")]),
        .testTarget(name: "APNWTests", dependencies: ["APNW"], path: "Tests/APNWTests"),
    ]
)
