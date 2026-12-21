package com.ashishkhokhar.stickos.core;

import java.io.IOException;
import java.net.InetSocketAddress;
import java.net.Socket;

/**
 * Opens a TCP connection over a specific network. On Android this wraps Network.getSocketFactory(), so traffic to the
 * stick goes over the stick's Wi-Fi even while the phone's internet stays on mobile data.
 */
public interface Dialer {
    Socket dial(String host, int port, int timeoutMs) throws IOException;

    /** The system's default route (desktop tests, or the stick found on the home network). */
    Dialer DEFAULT = (host, port, timeoutMs) -> {
        Socket s = new Socket();
        s.connect(new InetSocketAddress(host, port), timeoutMs);
        return s;
    };
}
