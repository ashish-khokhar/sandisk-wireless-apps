// Runs the phone app's local server on a desktop JVM, for tests: java ServerHarness <bundleDir> <stickHost:port> <port> <token> [allowThirdParty]
import com.ashishkhokhar.stickos.core.*;
import java.io.File;
import java.nio.file.Files;
import java.util.HashSet;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class ServerHarness {
    public static void main(String[] a) throws Exception {
        File bundleDir = new File(a[0]);
        String[] up = a[1].split(":");
        int port = Integer.parseInt(a[2]);
        boolean third = a.length > 4 && a[4].equals("true");
        Set<String> trusted = new HashSet<>();
        String bj = new String(Files.readAllBytes(new File(bundleDir, "_app/bundle.json").toPath()), "UTF-8");
        Matcher m = Pattern.compile("\"id\":\\s*\"([^\"]+)\"").matcher(bj);
        while (m.find()) trusted.add(m.group(1));
        StickServer s = new StickServer(new Bundle.Dir(bundleDir), a[3], new StickServer.Policy() {
            public boolean isTrustedApp(String id) { return trusted.contains(id); }
            public boolean allowThirdParty() { return third; }
        }, why -> System.out.println("UPSTREAM FAILED: " + why), new File(System.getProperty("java.io.tmpdir")));
        s.start(port);
        // stick on a non-80 port in tests: wrap the dialer
        int stickPort = Integer.parseInt(up[1]);
        s.setUpstream((h, p, t) -> Dialer.DEFAULT.dial(h, stickPort, t), up[0], 80);
        StickProbe.Info i = StickProbe.probe((h, p, t) -> Dialer.DEFAULT.dial(h, stickPort, t), up[0], 2000);
        System.out.println("PROBE " + (i == null ? "null" : i.toJson()));
        System.out.println("READY " + s.origin() + " trusted=" + trusted);
        Thread.currentThread().join();
    }
}
