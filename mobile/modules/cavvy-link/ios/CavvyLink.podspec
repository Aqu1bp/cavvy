Pod::Spec.new do |s|
  s.name           = 'CavvyLink'
  s.version        = '0.1.0'
  s.summary        = "The phone's links to its machines: SSH to a server, TLS to the Mac."
  s.description    = s.summary
  s.author         = 'Cavvy'
  s.homepage       = 'https://github.com/Aqu1bp/cavvy'
  s.license        = 'MIT'
  s.platforms      = { :ios => '16.4' }
  s.source         = { git: '' }
  s.static_framework = true
  s.swift_version  = '5.9'
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.swift'

  # SwiftNIO SSH: the SSH client (key exchange, the phone's ed25519 key, exec, direct-tcpip forwards).
  spm_dependency(s,
    url: 'https://github.com/apple/swift-nio-ssh.git',
    requirement: { kind: 'upToNextMinorVersion', minimumVersion: '0.15.2' },
    products: ['NIOSSH']
  )
  spm_dependency(s,
    url: 'https://github.com/apple/swift-nio.git',
    requirement: { kind: 'upToNextMajorVersion', minimumVersion: '2.105.0' },
    products: ['NIOCore', 'NIOPosix']
  )
end
