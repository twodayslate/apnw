// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "APNW",
    products: [.library(name: "APNW", targets: ["APNW"])],
    dependencies: [.package(url: "https://github.com/twodayslate/app-attest.git", revision: "7870633ba25ec63239091f6eb96f4da0674dcfc5")],
    targets: [
        .target(name: "APNW", dependencies: [.product(name: "AppAttest", package: "app-attest")]),
        .testTarget(name: "APNWTests", dependencies: ["APNW"], path: "Tests/APNWTests"),
    ]
)
