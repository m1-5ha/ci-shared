// deadcode.dart: declarations of a Dart package that nothing refers to, from
// the resolved AST (not grep, so a same-named member elsewhere does not hide a
// dead one). Prints JSON CANDIDATES for an audit agent to judge, not verdicts:
// it cannot see native code, reflection by string, or another package.
//
// Run from the package root, with the package's own `analyzer`:
//   dart --packages=.dart_tool/package_config.json <this file> [--out=PATH]
//
// Kinds: `unused` (no reference at all), `test-only` (only test code refers to
// it), `param-never-passed` (optional parameter no call passes),
// `enum-value-unused`. Private names are left to the analyzer's unused_element,
// except parameters.

import 'dart:convert';
import 'dart:io';

import 'package:analyzer/dart/analysis/analysis_context_collection.dart';
import 'package:analyzer/dart/analysis/results.dart';
import 'package:analyzer/dart/ast/ast.dart';
import 'package:analyzer/dart/ast/visitor.dart';
import 'package:analyzer/dart/element/element.dart';

final root = Directory.current.absolute.path;

/// `package:<name>/`, from the pubspec.
final packageUri = 'package:${RegExp(r'^name:\s*(\S+)', multiLine: true).firstMatch(File('$root/pubspec.yaml').readAsStringSync())!.group(1)}/';

const testDirs = ['test', 'integration_test'];
const generatedSuffixes = ['.g.dart', '.freezed.dart', '.gr.dart', '.mocks.dart'];

/// [keyOf] an element -> how often lib and test code refer to it.
final libRefs = <String, int>{};
final testRefs = <String, int>{};

/// Parameters some call passes, and functions used as a value (their calls are
/// not visible, so nothing can be said about their parameters).
final passed = <String>{};
final tornOff = <String>{};
final invoked = <String>{};

/// Member -> the members that override it: a use of any is a use of all.
final overriders = <String, Set<String>>{};

int usesOf(Map<String, int> refs, String key) =>
    (refs[key] ?? 0) + (overriders[key] ?? const {}).fold(0, (n, k) => n + usesOf(refs, k));

final declared = <Declared>[];

class Declared {
  Declared(this.key, this.id, this.kind, this.name, this.file, this.line, {this.owner, this.enclosing});

  /// [keyOf] the declaration, its function (a parameter) and its class.
  final String key;
  final String? owner, enclosing;

  /// The bare name.
  final String id;
  final String kind, name, file;
  final int line;
}

Element canonical(Element e) {
  final base = e.baseElement;
  // A field and its implicit getter and setter are one thing.
  if (base is PropertyAccessorElement && !base.isOriginDeclaration) {
    return base.variable.baseElement;
  }
  return base;
}

/// Identity by name path. Test code can sit in its own analysis context, where
/// the same declaration is another [Element] object.
String keyOf(Element element) {
  final e = canonical(element);
  final kind = switch (e) {
    GetterElement() => 'get ',
    SetterElement() => 'set ',
    FormalParameterElement() => 'param ',
    _ => '',
  };
  final up = e.enclosingElement;
  final parent = up == null || up is LibraryElement ? '${e.library?.uri}' : keyOf(up);
  return '$parent/$kind${e.name}';
}

class Refs extends RecursiveAstVisitor<void> {
  Refs(this.isTest);
  final bool isTest;

  /// Declarations around the current node: a self-reference is not a use.
  final enclosing = <String>[];

  void use(Element? e) {
    if (e == null) return;
    final c = canonical(e);
    // Locals and what other packages declare are of no interest.
    if (c.library?.uri.toString().startsWith(packageUri) != true) return;
    final key = keyOf(c);
    if (enclosing.contains(key)) return;
    final map = isTest ? testRefs : libRefs;
    map[key] = (map[key] ?? 0) + 1;
    // A constructor use is a use of its class.
    if (c is ConstructorElement) use(c.enclosingElement);
  }

  void inside(Element? e, void Function() visit) {
    if (e == null) return visit();
    enclosing.add(keyOf(e));
    visit();
    enclosing.removeLast();
  }

  void tearOff(Element? e) {
    if (e is ExecutableElement) tornOff.add(keyOf(e));
  }

  @override
  void visitComment(Comment node) {} // a doc reference is not a use

  @override
  void visitImportDirective(ImportDirective node) {}

  @override
  void visitExportDirective(ExportDirective node) {}

  @override
  void visitFunctionDeclaration(FunctionDeclaration node) =>
      inside(node.declaredFragment?.element, () => super.visitFunctionDeclaration(node));

  @override
  void visitMethodDeclaration(MethodDeclaration node) {
    final e = node.declaredFragment?.element;
    final owner = e?.enclosingElement;
    if (e != null && owner is InterfaceElement) {
      final name = Name.forElement(e);
      for (final up in name == null ? const <ExecutableElement>[] : owner.getOverridden(name) ?? const <ExecutableElement>[]) {
        (overriders[keyOf(up)] ??= {}).add(keyOf(e));
      }
    }
    inside(e, () => super.visitMethodDeclaration(node));
  }

  /// A generated Drift table overrides the getters of the table class.
  @override
  void visitFieldDeclaration(FieldDeclaration node) {
    for (final v in node.fields.variables) {
      final e = v.declaredFragment?.element;
      final owner = e?.enclosingElement;
      final getter = e is FieldElement ? e.getter : null;
      if (getter == null || owner is! InterfaceElement) continue;
      final name = Name.forElement(getter);
      for (final up in name == null ? const <ExecutableElement>[] : owner.getOverridden(name) ?? const <ExecutableElement>[]) {
        (overriders[keyOf(up)] ??= {}).add(keyOf(getter));
      }
    }
    super.visitFieldDeclaration(node);
  }

  @override
  void visitClassDeclaration(ClassDeclaration node) =>
      inside(node.declaredFragment?.element, () => super.visitClassDeclaration(node));

  @override
  void visitSimpleIdentifier(SimpleIdentifier node) {
    if (node.inDeclarationContext()) return;
    use(node.element);
    final parent = node.parent;
    final called = parent is MethodInvocation && parent.methodName == node ||
        parent is DotShorthandInvocation ||
        parent is ConstructorName ||
        parent is SuperConstructorInvocation ||
        parent is RedirectingConstructorInvocation;
    if (!called) tearOff(node.element);
    super.visitSimpleIdentifier(node);
  }

  @override
  void visitNamedType(NamedType node) {
    use(node.element);
    super.visitNamedType(node);
  }

  @override
  void visitConstructorName(ConstructorName node) {
    use(node.element);
    super.visitConstructorName(node);
  }

  @override
  void visitConstructorReference(ConstructorReference node) {
    tearOff(node.constructorName.element);
    super.visitConstructorReference(node);
  }

  @override
  void visitSuperConstructorInvocation(SuperConstructorInvocation node) {
    use(node.element);
    super.visitSuperConstructorInvocation(node);
  }

  @override
  void visitRedirectingConstructorInvocation(RedirectingConstructorInvocation node) {
    use(node.element);
    super.visitRedirectingConstructorInvocation(node);
  }

  @override
  void visitDotShorthandConstructorInvocation(DotShorthandConstructorInvocation node) {
    use(node.element);
    super.visitDotShorthandConstructorInvocation(node);
  }

  @override
  void visitConstructorDeclaration(ConstructorDeclaration node) {
    final e = node.declaredFragment?.element;
    // `factory A() = B`: A's parameters go to B unseen.
    if (node.redirectedConstructor != null) {
      tearOff(e);
      tearOff(node.redirectedConstructor!.element);
    }
    for (final p in e?.formalParameters ?? const <FormalParameterElement>[]) {
      if (p is SuperFormalParameterElement) {
        final up = p.superConstructorParameter;
        if (up != null) passed.add(keyOf(up));
      }
    }
    final up = e?.superConstructor;
    if (up != null) {
      use(up);
      invoked.add(keyOf(up));
    }
    super.visitConstructorDeclaration(node);
  }

  @override
  void visitArgumentList(ArgumentList node) {
    for (final a in node.arguments) {
      final p = a.correspondingParameter;
      if (p == null) continue;
      passed.add(keyOf(p));
      final f = p.enclosingElement;
      if (f != null) invoked.add(keyOf(f));
    }
    // A call without arguments is a call too.
    final Element? target = switch (node.parent) {
      MethodInvocation(:final methodName) => methodName.element,
      InstanceCreationExpression(:final constructorName) => constructorName.element,
      SuperConstructorInvocation(:final element) => element,
      RedirectingConstructorInvocation(:final element) => element,
      _ => null,
    };
    if (target != null) invoked.add(keyOf(target));
    super.visitArgumentList(node);
  }

  @override
  void visitAssignmentExpression(AssignmentExpression node) {
    use(node.readElement);
    use(node.writeElement);
    use(node.element);
    super.visitAssignmentExpression(node);
  }

  @override
  void visitPrefixExpression(PrefixExpression node) {
    use(node.readElement);
    use(node.writeElement);
    use(node.element);
    super.visitPrefixExpression(node);
  }

  @override
  void visitPostfixExpression(PostfixExpression node) {
    use(node.readElement);
    use(node.writeElement);
    use(node.element);
    super.visitPostfixExpression(node);
  }

  @override
  void visitPatternField(PatternField node) {
    use(node.element);
    super.visitPatternField(node);
  }

  @override
  void visitExtensionOverride(ExtensionOverride node) {
    use(node.element);
    super.visitExtensionOverride(node);
  }
}

class Declarations extends RecursiveAstVisitor<void> {
  Declarations(this.unit, this.file);
  final CompilationUnit unit;
  final String file;

  bool pragma(NodeList<Annotation> metadata) => metadata.any((m) => m.name.name == 'pragma');

  void add(Element? e, String kind, int offset) {
    if (e == null) return;
    final name = e.name ?? '';
    final ownerName = e.enclosingElement?.name;
    final up = e.enclosingElement;
    declared.add(Declared(keyOf(e), name, kind, ownerName == null ? name : '$ownerName.$name', file,
        unit.lineInfo.getLocation(offset).lineNumber,
        enclosing: up == null || up is LibraryElement ? null : keyOf(up)));
  }

  void params(FormalParameterList? list, ExecutableElement? f) {
    if (list == null || f == null) return;
    for (final p in list.parameters) {
      final e = p.declaredFragment?.element;
      if (e == null || !e.isOptional || e.name == 'key') continue;
      final up = f.enclosingElement;
      declared.add(Declared(keyOf(e), e.name ?? '', 'param', '${up?.name ?? ''}.${f.name ?? ''}(${e.name})', file,
          unit.lineInfo.getLocation(p.offset).lineNumber,
          owner: keyOf(f), enclosing: up == null || up is LibraryElement ? null : keyOf(up)));
    }
  }

  bool overrides(ExecutableElement e) {
    final owner = e.enclosingElement;
    if (owner is! InterfaceElement) return false;
    final name = Name.forElement(e);
    return name != null && (owner.getOverridden(name)?.isNotEmpty ?? false);
  }

  @override
  void visitFunctionDeclaration(FunctionDeclaration node) {
    if (node.parent is CompilationUnit && !pragma(node.metadata) && node.name.lexeme != 'main') {
      final e = node.declaredFragment?.element;
      add(e, 'function', node.name.offset);
      params(node.functionExpression.parameters, e);
    }
    super.visitFunctionDeclaration(node);
  }

  @override
  void visitMethodDeclaration(MethodDeclaration node) {
    final e = node.declaredFragment?.element;
    if (e != null && !node.isOperator && !pragma(node.metadata) && !overrides(e)) {
      add(e, node.isGetter ? 'getter' : node.isSetter ? 'setter' : 'method', node.name.offset);
      params(node.parameters, e);
    }
    super.visitMethodDeclaration(node);
  }

  @override
  void visitConstructorDeclaration(ConstructorDeclaration node) {
    final e = node.declaredFragment?.element;
    // A named constructor nobody calls. The unnamed one dies with its class.
    if (node.name case final name? when !pragma(node.metadata)) add(e, 'constructor', name.offset);
    // A redirecting factory (Freezed) declares fields, not parameters.
    if (node.redirectedConstructor == null) params(node.parameters, e);
    super.visitConstructorDeclaration(node);
  }

  @override
  void visitFieldDeclaration(FieldDeclaration node) {
    for (final v in node.fields.variables) {
      final e = v.declaredFragment?.element;
      final getter = e is FieldElement ? e.getter : null;
      if (getter != null && overrides(getter)) continue;
      add(e, 'field', v.name.offset);
    }
    super.visitFieldDeclaration(node);
  }

  @override
  void visitTopLevelVariableDeclaration(TopLevelVariableDeclaration node) {
    for (final v in node.variables.variables) {
      add(v.declaredFragment?.element, 'variable', v.name.offset);
    }
    super.visitTopLevelVariableDeclaration(node);
  }

  @override
  void visitClassDeclaration(ClassDeclaration node) {
    if (!pragma(node.metadata)) add(node.declaredFragment?.element, 'class', node.offset);
    super.visitClassDeclaration(node);
  }

  @override
  void visitMixinDeclaration(MixinDeclaration node) {
    add(node.declaredFragment?.element, 'mixin', node.offset);
    super.visitMixinDeclaration(node);
  }

  @override
  void visitEnumDeclaration(EnumDeclaration node) {
    add(node.declaredFragment?.element, 'enum', node.offset);
    super.visitEnumDeclaration(node);
  }

  @override
  void visitEnumConstantDeclaration(EnumConstantDeclaration node) {
    add(node.declaredFragment?.element, 'enum-value', node.offset);
    super.visitEnumConstantDeclaration(node);
  }
}

Future<void> main(List<String> args) async {
  final out = args.where((a) => a.startsWith('--out=')).map((a) => a.substring(6)).firstOrNull;
  final sdk = File(Platform.resolvedExecutable).parent.parent.path;
  final dirs = ['lib', 'bin', ...testDirs].map((d) => '$root/$d').where((d) => Directory(d).existsSync()).toList();
  final collection = AnalysisContextCollection(includedPaths: dirs, sdkPath: sdk);
  var units = 0;
  final unresolved = <String>[];
  final seen = <String>{};
  for (final context in collection.contexts) {
    for (final path in context.contextRoot.analyzedFiles().where((f) => f.endsWith('.dart'))) {
      final library = await context.currentSession.getResolvedLibrary(path);
      if (library is! ResolvedLibraryResult) continue; // a part, or not a library
      for (final unit in library.units) {
        if (!seen.add(unit.path)) continue;
        units++;
        final rel = unit.path.substring(root.length + 1);
        final isTest = testDirs.any((d) => rel.startsWith('$d/'));
        if (unit.diagnostics.any((d) => d.diagnosticCode.severity.name == 'ERROR')) unresolved.add(rel);
        unit.unit.accept(Refs(isTest));
        final l10n = rel.contains('app_localizations');
        final generated = generatedSuffixes.any(rel.endsWith) || l10n && !rel.endsWith('app_localizations.dart');
        if (!isTest && !generated) unit.unit.accept(Declarations(unit.unit, rel));
      }
    }
  }

  final rows = <Map<String, Object>>[];
  final deadOwners = <String>{};
  void report(String verdict, Declared d) => rows.add({
        'verdict': verdict,
        'kind': d.kind,
        'name': d.name,
        'file': d.file,
        'line': d.line,
        'testRefs': usesOf(testRefs, d.key),
      });
  for (final d in declared.where((d) => d.kind != 'param')) {
    if (d.id.startsWith('_')) continue;
    if (usesOf(libRefs, d.key) > 0) continue;
    // Called by generated or framework code, by name.
    if (const {'toJson', 'fromJson', 'call', 'values'}.contains(d.id)) continue;
    // One row for a dead class, not one per member.
    if (deadOwners.contains(d.enclosing)) continue;
    deadOwners.add(d.key);
    final tests = usesOf(testRefs, d.key);
    report(d.kind == 'enum-value' ? 'enum-value-unused' : tests > 0 ? 'test-only' : 'unused', d);
  }
  for (final d in declared.where((d) => d.kind == 'param')) {
    if (passed.contains(d.key) || tornOff.contains(d.owner) || overriders.containsKey(d.owner)) continue;
    if (!invoked.contains(d.owner) || deadOwners.contains(d.owner) || deadOwners.contains(d.enclosing)) continue;
    report('param-never-passed', d);
  }
  rows.sort((a, b) => '${a['verdict']}${a['file']}'.compareTo('${b['verdict']}${b['file']}'));
  final counts = <String, int>{};
  for (final r in rows) {
    counts[r['verdict']! as String] = (counts[r['verdict']! as String] ?? 0) + 1;
  }
  final json = const JsonEncoder.withIndent(' ').convert({
    'units': units,
    'declarations': declared.length,
    'counts': counts,
    // References in a file that does not resolve may be missing: regenerate first.
    'unresolvedFiles': unresolved,
    'candidates': rows,
  });
  if (out == null) {
    stdout.writeln(json);
  } else {
    File(out).writeAsStringSync(json);
    stdout.writeln(jsonEncode({'out': out, 'units': units, 'declarations': declared.length, 'counts': counts, 'unresolvedFiles': unresolved}));
  }
  await collection.dispose();
  exit(0);
}
