import deal.codegen.jvm.JvmJson;
import java.io.DataInputStream;
import java.util.List;
import java.util.Map;

/** External test adapter only; executes the unchanged pinned FragmentRegions.java. */
public final class FragmentRegionsDescribeOracle {
    private static String readUnits(DataInputStream input) throws Exception {
        int length = input.readInt();
        char[] units = new char[length];
        for (int index = 0; index < length; index++) units[index] = input.readChar();
        return new String(units);
    }

    private static String quote(String text) {
        return "\"" + JvmJson.escapeString(text) + "\"";
    }

    private static void append(StringBuilder out, Object data) {
        if (data instanceof List<?> list) {
            out.append('[');
            for (int index = 0; index < list.size(); index++) {
                if (index > 0) out.append(',');
                append(out, list.get(index));
            }
            out.append(']');
        } else if (data instanceof Map<?, ?> map) {
            out.append('{');
            boolean first = true;
            for (Map.Entry<?, ?> entry : map.entrySet()) {
                if (!first) out.append(',');
                first = false;
                out.append(quote(String.valueOf(entry.getKey()))).append(':');
                append(out, entry.getValue());
            }
            out.append('}');
        } else if (data instanceof String text) {
            out.append(quote(text));
        } else if (data instanceof Number || data instanceof Boolean) {
            out.append(data);
        } else {
            throw new AssertionError("Unexpected projection: " + data);
        }
    }

    public static void main(String[] args) throws Exception {
        var input = new DataInputStream(System.in);
        String classes = readUnits(input), fields = readUnits(input), functions = readUnits(input),
            view = readUnits(input);
        try {
            Map<String, Object> facts = FragmentRegions.describe(classes, fields, functions, view);
            StringBuilder out = new StringBuilder("{\"ok\":{");
            String[] keys = {"classes", "imports", "functions", "fields"};
            for (int index = 0; index < keys.length; index++) {
                if (index > 0) out.append(',');
                out.append(quote(keys[index])).append(':');
                append(out, facts.get(keys[index]));
            }
            out.append("}}");
            System.out.print(out);
        } catch (RuntimeException error) {
            System.out.print("{\"error\":" + quote(error.getMessage())
                + ",\"type\":" + quote(error.getClass().getName()) + "}");
        }
    }
}
