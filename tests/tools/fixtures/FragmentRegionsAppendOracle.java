import deal.codegen.jvm.JvmJson;
import deal.ui.UiDiagnostic;
import java.io.DataInputStream;

/** External test adapter only; executes the unchanged pinned FragmentRegions.java. */
public final class FragmentRegionsAppendOracle {
    private static String readUnits(DataInputStream input) throws Exception {
        int length = input.readInt();
        char[] units = new char[length];
        for (int index = 0; index < length; index++) units[index] = input.readChar();
        return new String(units);
    }

    private static String quote(String text) {
        return "\"" + JvmJson.escapeString(text) + "\"";
    }

    public static void main(String[] args) throws Exception {
        var input = new DataInputStream(System.in);
        String source = readUnits(input), nodes = readUnits(input);
        try {
            String result = FragmentRegions.appendViewNodes(source, nodes);
            System.out.print("{\"result\":" + quote(result) + "}");
        } catch (IllegalArgumentException | UiDiagnostic error) {
            String diagnostic = "";
            if (error instanceof UiDiagnostic ui) {
                diagnostic = ",\"code\":" + quote(ui.code()) + ",\"file\":" + quote(ui.file().toString())
                    + ",\"line\":" + ui.line() + ",\"column\":" + ui.column()
                    + ",\"endLine\":" + ui.endLine() + ",\"endColumn\":" + ui.endColumn();
            }
            System.out.print("{\"message\":" + quote(error.getMessage()) + diagnostic + "}");
        }
    }
}
