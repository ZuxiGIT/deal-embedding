import deal.ast.ClassDeclaration;
import deal.ast.ExportDeclaration;
import deal.ast.FunctionDeclaration;
import deal.ast.ImportDeclaration;
import deal.ast.LiteralExpr;
import deal.ast.LiteralValue;
import deal.ast.ProgramNode;
import deal.ast.ReturnStatement;
import deal.codegen.jvm.JvmJson;
import deal.lexer.Lexer;
import deal.parser.Parser;
import deal.ui.UiCheckpointCompiler;
import deal.ui.UiParser;
import deal.ui.UiSourceGenerator;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collection;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.stream.Collectors;

/** Host-test oracle for the compiler-owned fields projected by Android's ExperienceCompiler. */
public class ManifestOracle {
    private static String quote(String value) {
        return "\"" + JvmJson.escapeString(value) + "\"";
    }

    private static String array(Collection<String> values) {
        return values.stream().map(ManifestOracle::quote).collect(Collectors.joining(",", "[", "]"));
    }

    private static ProgramNode parse(Path path, String source) {
        return new Parser(new Lexer(source, path.toString()).tokenize().tokens(), path.toString()).parse().program();
    }

    // Read the JVM producer's generated DEAL export, not a reconstruction
    // of its schema inputs. The host test also invokes the compiled export.
    private static String bridgeDigest(ProgramNode generated) {
        for (var statement : generated.statements()) {
            if (statement instanceof ExportDeclaration export
                    && export.declaration() instanceof FunctionDeclaration function
                    && function.name().equals("bridgeSchemaDigest")
                    && function.body().statements().size() == 1
                    && function.body().statements().getFirst() instanceof ReturnStatement returned
                    && returned.expr().orElseThrow() instanceof LiteralExpr literal
                    && literal.value() instanceof LiteralValue.StringLiteral digest) {
                return digest.value();
            }
        }
        throw new IllegalStateException("No generated JVM bridgeSchemaDigest export");
    }

    public static void main(String[] args) throws Exception {
        Path project = Path.of(args[0]);
        Path framework = Path.of(args[1]);
        Path app = project.resolve("src/experience.deal");
        Path view = project.resolve("src/experience.dealui");
        Path packPath = project.resolve("src/platform.dealui-pack");
        var externals = new LinkedHashMap<String, String>();
        for (int i = 2; i < args.length; i += 2) {
            externals.put(args[i], Files.readString(project.resolve(args[i + 1])));
        }
        var pack = UiParser.parsePack(packPath, Files.readString(packPath));
        String deal = Files.readString(app);
        String submitted = UiSourceGenerator.compilerSource(deal);
        var generated = UiSourceGenerator.generate(view, Files.readString(view), app, deal,
                Map.of("./platform.dealui-pack", pack), framework, externals);
        Files.writeString(project.resolve("effect-handlers.json"), "{\"policies\":"
                + generated.checked().effectPolicies().size() + ",\"failures\":"
                + generated.checked().effectFailures().size() + "}");
        // Invoke the actual embedding validation on the lowered JVM graph.
        try {
            PayloadConsumption.verify(generated.checked(), pack);
        } catch (IllegalStateException failure) {
            if (!failure.getMessage().startsWith("PAYLOAD_UNCONSUMED ")) throw failure;
            Files.writeString(project.resolve("payload-verdict.json"), quote(failure.getMessage()));
            return;
        }
        Files.writeString(project.resolve("payload-verdict.json"), "null");
        if (Boolean.getBoolean("payload.only")) return;
        String augmented = submitted + generated.augmentation();
        var imports = parse(app, submitted).statements().stream()
                .filter(ImportDeclaration.class::isInstance).map(ImportDeclaration.class::cast)
                .map(ImportDeclaration::modulePath).toList();
        var declarations = new ArrayList<String>();
        for (var statement : parse(app, augmented).statements()) {
            var declaration = statement instanceof ExportDeclaration export ? export.declaration() : statement;
            if (declaration instanceof ClassDeclaration clazz && clazz.name().equals("AppState")) {
                for (var field : clazz.fields()) declarations.add(field.name());
            }
        }
        Files.writeString(app, augmented);
        Path entry = project.resolve("src/experience_entry.deal");
        Files.writeString(entry, generated.source());
        Path diagnostics = project.resolve("diagnostics.json");
        int status = UiCheckpointCompiler.compile(entry, project.resolve("output"), diagnostics);
        if (status != 0) throw new IllegalStateException(Files.readString(diagnostics));

        Files.writeString(project.resolve("bridge-digest.json"), quote(bridgeDigest(parse(entry, generated.source()))) + "\n");
        var metadata = generated.checked().metadata();
        Files.writeString(project.resolve("compiler-facts.json"), "{\"imports\":" + array(imports)
                + ",\"declarations\":" + array(declarations)
                + ",\"packDigests\":" + array(metadata.packDigests().values())
                + ",\"packVersions\":" + array(metadata.packVersions().values())
                + ",\"issuedPackDigest\":" + quote(pack.digest())
                + ",\"issuedPackVersion\":" + quote(pack.version()) + "}\n");
    }
}
